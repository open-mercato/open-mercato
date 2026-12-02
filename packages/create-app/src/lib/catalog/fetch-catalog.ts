import type {
  CatalogFetchResult,
  CatalogInstallRecipe,
  CatalogInstallRecipeStep,
  CatalogLicense,
  CatalogModule,
  CatalogSource,
  PickerIndex,
} from './types.js'

export const DEFAULT_PICKER_URL = 'https://modules.openmercato.com/picker.json'
export const PICKER_URL_ENV = 'OM_MODULES_PICKER_URL'
export const CATALOG_TIMEOUT_MS = 4000

export type CatalogResponse = {
  status: number
  ok: boolean
  json(): Promise<unknown>
}

export type CatalogFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<CatalogResponse>

const SOURCES: readonly CatalogSource[] = ['core', 'official', 'community', 'third-party', 'enterprise']
const LICENSE_KINDS: readonly CatalogLicense['kind'][] = ['osi', 'proprietary', 'enterprise', 'unknown']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === 'string'
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString)

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g

export const printableText = (text: string) => text.replace(CONTROL_CHARACTERS, ' ')

/** Catalog values with every string freed of control characters, which could rewrite the terminal they print to. */
export function printable(value: unknown): unknown {
  if (isString(value)) return printableText(value)
  if (Array.isArray(value)) return value.map(printable)
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [printableText(key), printable(item)]))
  return value
}

function toInstallByLine(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null
  const commands: Record<string, string> = {}
  for (const [line, command] of Object.entries(value)) if (isString(command)) commands[line] = command
  return commands
}

function toInstallationByLine(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null
  const recipes: Record<string, unknown> = {}
  for (const [line, recipe] of Object.entries(value)) recipes[line] = recipe
  return recipes
}

function toCatalogModule(value: unknown): CatalogModule | null {
  if (!isRecord(value)) return null
  const license = value.license
  if (
    !isString(value.id) ||
    !isString(value.from) ||
    !isString(value.title) ||
    !isString(value.description) ||
    !isStringArray(value.requires) ||
    !isString(value.locator) ||
    !isStringArray(value.verifiedOn) ||
    !isString(value.install) ||
    !isRecord(license)
  ) {
    return null
  }
  const source = SOURCES.find((candidate) => candidate === value.source)
  const kind = LICENSE_KINDS.find((candidate) => candidate === license.kind)
  if (!source || !kind) return null
  if (!(license.spdx === null || isString(license.spdx))) return null
  const tier = value.tier === 'listed' || value.tier === 'verified' ? value.tier : null
  const installationByLine = toInstallationByLine(value.installationByLine)
  return {
    id: value.id,
    from: value.from,
    title: value.title,
    description: value.description,
    requires: value.requires,
    source,
    locator: value.locator,
    license: { spdx: license.spdx, kind },
    tier,
    verifiedOn: value.verifiedOn,
    install: value.install,
    installByLine: toInstallByLine(value.installByLine),
    ...(installationByLine !== null ? { installationByLine } : {}),
    inPresets: isStringArray(value.inPresets) ? value.inPresets : [],
    presetNote: isString(value.presetNote) ? value.presetNote : null,
    conflictsWith: isStringArray(value.conflictsWith) ? value.conflictsWith : [],
    warning: isString(value.warning) && value.warning.trim() !== '' ? value.warning : null,
  }
}

export function parsePickerIndex(value: unknown): PickerIndex | null {
  if (!isRecord(value) || value.schemaVersion !== 1) return null
  if (!isString(value.generatedAt) || !isStringArray(value.lines) || !Array.isArray(value.modules)) return null
  const modules = value.modules
    .map((entry) => toCatalogModule(printable(entry)))
    .filter((entry): entry is CatalogModule => entry !== null)
  return { schemaVersion: 1, generatedAt: value.generatedAt, lines: value.lines.map(printableText), modules }
}

export function resolvePickerUrl(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[PICKER_URL_ENV]?.trim()
  return override ? override : DEFAULT_PICKER_URL
}

export function catalogLineFor(version: string, lines: readonly string[]): string | null {
  const match = /^(\d+)\.(\d+)\.\d+(?:-([0-9A-Za-z.-]+))?$/.exec(version.trim())
  if (!match) return null
  const prerelease = match[3] ?? ''
  const key = `${Number(match[1])}.${Number(match[2])}`
  if (/(^|[.-])develop([.-]|$)/.test(prerelease)) return lines.includes('next') ? 'next' : null
  // A canary previews a pull request: on a release branch its x.y line is in the catalog; on main it is not yet
  // (main moves to the next minor at the release cut), so it runs the unreleased line like a develop snapshot.
  if (/(^|[.-])canary([.-]|$)/.test(prerelease) && !lines.includes(key)) return lines.includes('next') ? 'next' : null
  return lines.includes(key) ? key : null
}

export async function fetchPickerCatalog(options: {
  url?: string
  fetchImpl?: CatalogFetch
  timeoutMs?: number
} = {}): Promise<CatalogFetchResult> {
  const url = options.url ?? DEFAULT_PICKER_URL
  const timeoutMs = options.timeoutMs ?? CATALOG_TIMEOUT_MS
  const fetchImpl: CatalogFetch = options.fetchImpl ?? ((target, init) => fetch(target, init))
  let reason = 'no response'
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) {
        reason = `HTTP ${response.status}`
        if (response.status < 500) break
        continue
      }
      const index = parsePickerIndex(await response.json())
      if (!index) return { status: 'unavailable', url, reason: 'unsupported picker.json format' }
      return { status: 'ok', url, index }
    } catch (error: unknown) {
      reason = error instanceof Error ? error.message : String(error)
    }
  }
  return { status: 'unavailable', url, reason }
}

const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const NPM_NAME_MAX_LENGTH = 214
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const EXACT_VERSION_MAX_LENGTH = 128
const MODULE_ID = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/
const MODULE_ID_MAX_LENGTH = 64
const ENV_FLAG_KEY = /^OM_ENABLE_[A-Z0-9_]+$/
const ENV_FLAG_KEY_MAX_LENGTH = 128
const ENTERPRISE_FLAG = /^OM_ENABLE_ENTERPRISE_/
const STEP_SEPARATOR = ' && '
const COMMAND_MAX_LENGTH = 2048
const MAX_RECIPE_STEPS = 16
const MAX_PACKAGE_ADD_SPECS = 16
const OPEN_MERCATO_SCOPE = '@open-mercato/'
const CORE_PACKAGE = '@open-mercato/core'
const ENTERPRISE_PACKAGE = '@open-mercato/enterprise'

type PackageSpec = { name: string; version: string }

type InstallStep =
  | { kind: 'module-add'; spec: PackageSpec; allowThirdParty: boolean; moduleId: string | null }
  | { kind: 'module-enable'; name: string; moduleId: string }
  | { kind: 'package-add'; specs: PackageSpec[] }
  | { kind: 'env-flag'; key: string }
  | { kind: 'generate' }

const isPackageName = (token: string | undefined): token is string =>
  token !== undefined && token.length <= NPM_NAME_MAX_LENGTH && NPM_NAME.test(token)

const isExactVersion = (token: string | undefined): token is string =>
  token !== undefined && token.length <= EXACT_VERSION_MAX_LENGTH && EXACT_VERSION.test(token)

export const isCatalogModuleId = (token: string | undefined): token is string =>
  token !== undefined && token.length <= MODULE_ID_MAX_LENGTH && MODULE_ID.test(token)

const isEnvFlagKey = (token: string | undefined): token is string =>
  token !== undefined && token.length <= ENV_FLAG_KEY_MAX_LENGTH && ENV_FLAG_KEY.test(token)

const hasOnlyKeys = (record: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(record).every((key) => allowed.includes(key))

function parsePackageSpec(token: string | undefined): PackageSpec | null {
  if (token === undefined) return null
  const at = token.lastIndexOf('@')
  if (at <= 0) return null
  const name = token.slice(0, at)
  const version = token.slice(at + 1)
  return isPackageName(name) && isExactVersion(version) ? { name, version } : null
}

function parseModuleAdd(rest: string[]): InstallStep | null {
  const spec = parsePackageSpec(rest[0])
  if (!spec) return null
  let position = 1
  const allowThirdParty = rest[position] === '--allow-third-party'
  if (allowThirdParty) position += 1
  let moduleId: string | null = null
  if (rest[position] === '--module') {
    const candidate = rest[position + 1]
    if (!isCatalogModuleId(candidate)) return null
    moduleId = candidate
    position += 2
  }
  return position === rest.length ? { kind: 'module-add', spec, allowThirdParty, moduleId } : null
}

function parseInstallStep(segment: string): InstallStep | null {
  const tokens = segment.split(' ')
  const [first, second, third, fourth, ...rest] = tokens
  if (first === 'yarn' && second === 'generate' && tokens.length === 2) return { kind: 'generate' }
  if (first === 'yarn' && second === 'add' && tokens.length > 2) {
    const specs = tokens.slice(2).map(parsePackageSpec)
    return specs.every((spec): spec is PackageSpec => spec !== null) ? { kind: 'package-add', specs } : null
  }
  if (first === 'echo') {
    const isFlag =
      tokens.length === 4 &&
      second !== undefined &&
      second.endsWith('=true') &&
      isEnvFlagKey(second.slice(0, -'=true'.length)) &&
      third === '>>' &&
      fourth === '.env'
    return isFlag ? { kind: 'env-flag', key: second.slice(0, -'=true'.length) } : null
  }
  if (first !== 'yarn' || second !== 'mercato' || third !== 'module') return null
  if (fourth === 'add') return parseModuleAdd(rest)
  const [name, flag, moduleId] = rest
  if (fourth === 'enable' && rest.length === 3 && isPackageName(name) && flag === '--module' && isCatalogModuleId(moduleId)) {
    return { kind: 'module-enable', name, moduleId }
  }
  return null
}

function parseInstallSteps(command: string): InstallStep[] | null {
  if (command.length > COMMAND_MAX_LENGTH) return null
  const steps: InstallStep[] = []
  for (const segment of command.split(STEP_SEPARATOR)) {
    const step = parseInstallStep(segment)
    if (!step) return null
    steps.push(step)
  }
  return steps.some((step) => step.kind !== 'generate') ? steps : null
}

const formatPackageSpec = (spec: PackageSpec) => `${spec.name}@${spec.version}`

function formatInstallStep(step: InstallStep): string {
  switch (step.kind) {
    case 'module-add':
      return [
        'yarn mercato module add',
        formatPackageSpec(step.spec),
        ...(step.allowThirdParty ? ['--allow-third-party'] : []),
        ...(step.moduleId ? ['--module', step.moduleId] : []),
      ].join(' ')
    case 'module-enable':
      return `yarn mercato module enable ${step.name} --module ${step.moduleId}`
    case 'package-add':
      return `yarn add ${step.specs.map(formatPackageSpec).join(' ')}`
    case 'env-flag':
      return `echo ${step.key}=true >> .env`
    case 'generate':
      return 'yarn generate'
  }
}

const formatInstallSteps = (steps: InstallStep[]) => steps.map(formatInstallStep).join(STEP_SEPARATOR)

/**
 * Generates the local enable command for a built-in Open Mercato core module using the known core package and the
 * shared module-ID validator, or null when the ID is invalid.
 */
export function formatCoreEnableCommand(moduleId: string): string | null {
  if (!isCatalogModuleId(moduleId)) return null
  return formatInstallStep({ kind: 'module-enable', name: CORE_PACKAGE, moduleId })
}

/**
 * The catalog command rebuilt from its parsed steps, or null unless every ` && ` step matches the grammar the
 * catalog emits (`yarn mercato module add|enable`, `yarn add <pkg>@<version>...`,
 * `echo OM_ENABLE_<NAME>=true >> .env`, `yarn generate`) and one of them installs or enables something: a package,
 * a `module add|enable` or an `OM_ENABLE_*` flag (how the catalog turns on modules a new app registers behind a
 * flag). create-app prints and stores the result for the user to paste, so it is an allowlist of exact tokens, not
 * a filter of shell characters.
 */
export function parseInstallCommand(command: string): string | null {
  const steps = parseInstallSteps(command)
  return steps ? formatInstallSteps(steps) : null
}

const isOpenMercatoPackage = (name: string) => name.startsWith(OPEN_MERCATO_SCOPE)

/**
 * True when the steps only touch what the entry may: packages that are the entry's own or come from the
 * `@open-mercato` scope, `--allow-third-party` exactly on a `module add` of a package outside that scope (the
 * catalog's rule), and enterprise flags only for the enterprise package.
 */
function stepsFitEntry(steps: InstallStep[], entry: CatalogModule): boolean {
  const allowedPackage = (name: string) => name === entry.from || isOpenMercatoPackage(name)
  return steps.every((step) => {
    switch (step.kind) {
      case 'module-add':
        return allowedPackage(step.spec.name) && step.allowThirdParty === !isOpenMercatoPackage(step.spec.name)
      case 'module-enable':
        return allowedPackage(step.name)
      case 'package-add':
        return step.specs.every((spec) => allowedPackage(spec.name))
      case 'env-flag':
        return !ENTERPRISE_FLAG.test(step.key) || entry.from === ENTERPRISE_PACKAGE
      case 'generate':
        return true
    }
  })
}

function parseInstallRecipeStep(value: unknown): InstallStep | null {
  if (!isRecord(value) || !isString(value.kind)) return null
  switch (value.kind) {
    case 'module-add': {
      if (!hasOnlyKeys(value, ['kind', 'package', 'version', 'moduleId', 'allowThirdParty'])) return null
      if (!isString(value.package) || !isString(value.version)) return null
      if (!isPackageName(value.package) || !isExactVersion(value.version)) return null
      let moduleId: string | null = null
      if (value.moduleId !== undefined && value.moduleId !== null) {
        if (!isString(value.moduleId) || !isCatalogModuleId(value.moduleId)) return null
        moduleId = value.moduleId
      }
      const allowThirdParty = !isOpenMercatoPackage(value.package)
      if (value.allowThirdParty !== undefined) {
        if (typeof value.allowThirdParty !== 'boolean' || value.allowThirdParty !== allowThirdParty) {
          return null
        }
      }
      return {
        kind: 'module-add',
        spec: { name: value.package, version: value.version },
        allowThirdParty,
        moduleId,
      }
    }
    case 'module-enable': {
      if (!hasOnlyKeys(value, ['kind', 'package', 'moduleId'])) return null
      if (!isString(value.package) || !isString(value.moduleId)) return null
      if (!isPackageName(value.package) || !isCatalogModuleId(value.moduleId)) return null
      return { kind: 'module-enable', name: value.package, moduleId: value.moduleId }
    }
    case 'package-add': {
      if (!hasOnlyKeys(value, ['kind', 'packages'])) return null
      if (!Array.isArray(value.packages) || value.packages.length === 0 || value.packages.length > MAX_PACKAGE_ADD_SPECS) {
        return null
      }
      const specs: PackageSpec[] = []
      for (const item of value.packages) {
        if (!isRecord(item) || !hasOnlyKeys(item, ['package', 'version'])) return null
        if (!isString(item.package) || !isString(item.version)) return null
        if (!isPackageName(item.package) || !isExactVersion(item.version)) return null
        specs.push({ name: item.package, version: item.version })
      }
      return { kind: 'package-add', specs }
    }
    case 'env-flag': {
      if (!hasOnlyKeys(value, ['kind', 'key'])) return null
      if (!isString(value.key) || !isEnvFlagKey(value.key)) return null
      return { kind: 'env-flag', key: value.key }
    }
    case 'generate': {
      if (!hasOnlyKeys(value, ['kind'])) return null
      return { kind: 'generate' }
    }
    default:
      return null
  }
}

function parseInstallRecipeSteps(value: unknown): InstallStep[] | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['steps'])) return null
  if (!Array.isArray(value.steps) || value.steps.length === 0 || value.steps.length > MAX_RECIPE_STEPS) {
    return null
  }
  const steps: InstallStep[] = []
  for (const item of value.steps) {
    const step = parseInstallRecipeStep(item)
    if (!step) return null
    steps.push(step)
  }
  return steps.some((step) => step.kind !== 'generate') ? steps : null
}

/** Validates a raw structured installation recipe against the entry and renders it locally, or returns null. */
export function renderInstallRecipe(recipe: unknown, entry: CatalogModule): string | null {
  const steps = parseInstallRecipeSteps(recipe)
  if (!steps || !stepsFitEntry(steps, entry)) return null
  const rendered = formatInstallSteps(steps)
  return rendered.length <= COMMAND_MAX_LENGTH ? rendered : null
}

/** Builds a canonical typed recipe from a validated legacy install command for `entry`, or null when invalid. */
export function installRecipeFromCommand(command: string, entry: CatalogModule): CatalogInstallRecipe | null {
  const steps = parseInstallSteps(command)
  if (!steps || !stepsFitEntry(steps, entry)) return null
  return {
    steps: steps.map((step): CatalogInstallRecipeStep => {
      switch (step.kind) {
        case 'module-add':
          return {
            kind: 'module-add',
            package: step.spec.name,
            version: step.spec.version,
            ...(step.moduleId !== null ? { moduleId: step.moduleId } : {}),
          }
        case 'module-enable':
          return { kind: 'module-enable', package: step.name, moduleId: step.moduleId }
        case 'package-add':
          return {
            kind: 'package-add',
            packages: step.specs.map((spec) => ({ package: spec.name, version: spec.version })),
          }
        case 'env-flag':
          return { kind: 'env-flag', key: step.key }
        case 'generate':
          return { kind: 'generate' }
      }
    }),
  }
}

export type RecipeParityStatus = 'absent' | 'matched' | 'invalid' | 'mismatch' | 'legacy-unavailable'

export type LineInstallationResolution = {
  command: string | null
  source: 'recipe' | 'legacy' | 'none'
  parity: RecipeParityStatus
  recipeCommand: string | null
  legacyCommand: string | null
}

function publishedLegacyCommandFor(entry: CatalogModule, line: string, lines: readonly string[]): string | null {
  const hasLineCommand = entry.installByLine !== null && Object.hasOwn(entry.installByLine, line)
  if (hasLineCommand) return entry.installByLine?.[line] ?? null
  return line === lines[0] ? entry.install : null
}

function legacyInstallCommandFor(entry: CatalogModule, line: string, lines: readonly string[]): string | null {
  const command = publishedLegacyCommandFor(entry, line, lines)
  const steps = typeof command === 'string' ? parseInstallSteps(command) : null
  return steps && stepsFitEntry(steps, entry) ? formatInstallSteps(steps) : null
}

/**
 * Resolves the installation instruction for an entry on `line`: the legacy command remains the eligibility authority,
 * and an optional structured recipe for `line` is adopted only after validation and exact rendered parity.
 */
export function resolveLineInstallation(
  entry: CatalogModule,
  line: string,
  lines: readonly string[],
): LineInstallationResolution {
  const legacyCommand = legacyInstallCommandFor(entry, line, lines)
  const recipes = entry.installationByLine ?? null
  const hasRecipe = recipes !== null && Object.hasOwn(recipes, line)

  if (legacyCommand === null) {
    if (!hasRecipe) {
      return { command: null, source: 'none', parity: 'absent', recipeCommand: null, legacyCommand: null }
    }
    const recipeCommand = renderInstallRecipe(recipes[line], entry)
    return {
      command: null,
      source: 'none',
      parity: recipeCommand === null ? 'invalid' : 'legacy-unavailable',
      recipeCommand,
      legacyCommand: null,
    }
  }

  if (!hasRecipe) {
    return { command: legacyCommand, source: 'legacy', parity: 'absent', recipeCommand: null, legacyCommand }
  }

  const recipeCommand = renderInstallRecipe(recipes[line], entry)
  if (recipeCommand === null) {
    return { command: legacyCommand, source: 'legacy', parity: 'invalid', recipeCommand: null, legacyCommand }
  }
  if (recipeCommand !== legacyCommand) {
    return { command: legacyCommand, source: 'legacy', parity: 'mismatch', recipeCommand, legacyCommand }
  }
  return { command: recipeCommand, source: 'recipe', parity: 'matched', recipeCommand, legacyCommand }
}

/**
 * Install command for an app on `line`: the catalog's command for that line, else `install` when `line` is the
 * latest line (`lines[0]`). Null otherwise: `install` pins the version verified on the latest line, which was
 * never verified on an older line or on `next`. Null as well for a command outside `parseInstallCommand`'s grammar
 * or one that installs a package or turns on a flag the entry has no claim to (`stepsFitEntry`).
 */
export function installCommandFor(entry: CatalogModule, line: string, lines: readonly string[]): string | null {
  return resolveLineInstallation(entry, line, lines).command
}

export type CatalogRecipeParityFailure = {
  id: string
  from: string
  line: string
  parity: Exclude<RecipeParityStatus, 'matched'>
  legacyCommand: string | null
  recipeCommand: string | null
}

/**
 * Publisher-facing parity audit for non-core entries. A line with no published legacy command has nothing to compare,
 * but an invalid structured recipe is still reported.
 */
export function checkCatalogRecipeParity(index: PickerIndex): CatalogRecipeParityFailure[] {
  const failures: CatalogRecipeParityFailure[] = []
  for (const entry of index.modules) {
    if (entry.source === 'core') continue
    const linesToCheck = new Set<string>(entry.verifiedOn)
    if (entry.installationByLine) {
      for (const line of Object.keys(entry.installationByLine)) linesToCheck.add(line)
    }
    for (const line of linesToCheck) {
      const resolved = resolveLineInstallation(entry, line, index.lines)
      if (resolved.parity !== 'invalid' && !publishedLegacyCommandFor(entry, line, index.lines)?.trim()) continue
      if (resolved.parity !== 'matched') {
        failures.push({
          id: entry.id,
          from: entry.from,
          line,
          parity: resolved.parity,
          legacyCommand: resolved.legacyCommand,
          recipeCommand: resolved.recipeCommand,
        })
      }
    }
  }
  return failures
}

const verifiedOnLine = (index: PickerIndex, line: string): CatalogModule[] =>
  index.modules.filter((entry) => entry.source !== 'core' && entry.verifiedOn.includes(line))

/** Non-core modules verified on the line, each with the install command of that line. */
export function selectableModules(index: PickerIndex, line: string | null): CatalogModule[] {
  if (line === null) return []
  return verifiedOnLine(index, line).flatMap((entry) => {
    const install = installCommandFor(entry, line, index.lines)
    return install === null ? [] : [{ ...entry, install }]
  })
}

/** Modules verified on the line for which the catalog gives no install command on that line; left out of the picker. */
export function modulesWithoutLineInstall(index: PickerIndex, line: string | null): CatalogModule[] {
  if (line === null) return []
  return verifiedOnLine(index, line).filter((entry) => installCommandFor(entry, line, index.lines) === null)
}
