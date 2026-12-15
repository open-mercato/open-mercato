import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript-js'
import type { WmsModuleRegistration } from '../legacy-wms-integrations'

export type IntegrationSpecDiscoveryItem = {
  path: string
  moduleName: string | null
  isOverlay: boolean
  requiredModules: string[]
  requiredEnvVars: string[]
  requiredAnyEnvVars: string[]
}

const MODULE_INTEGRATION_DIRECTORY_NAME = '__integration__'
const DISCOVERY_IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.mercato',
  '.next',
  'dist',
  '.turbo',
  'coverage',
  'test-results',
  '.yarn',
  '.cache',
  'tmp',
  'temp',
  '.claude',
  '.codex',
])
const INTEGRATION_META_FILE_NAMES = ['meta.ts', 'index.ts'] as const
const INTEGRATION_META_DEPENDENCY_KEYS = ['dependsOnModules', 'requiredModules', 'requiresModules'] as const
const INTEGRATION_META_ALL_DEPENDENCY_KEYS = [...INTEGRATION_META_DEPENDENCY_KEYS, 'optionalModules'] as const
const INTEGRATION_META_REQUIRED_ENV_KEYS = ['requiredEnvVars', 'requiresEnvVars'] as const
const INTEGRATION_META_REQUIRED_ANY_ENV_KEYS = ['requiredAnyEnvVars', 'requiresAnyEnvVars'] as const
const DEFAULT_OVERLAY_ROOT = 'packages/enterprise'
export const APP_ONLY_INTEGRATION_ENV_VAR = 'OM_INTEGRATION_APP_ONLY'
export const SKIP_METADATA_FILTERS_INTEGRATION_ENV_VAR = 'OM_INTEGRATION_SKIP_METADATA_FILTERS'
export const DISCOVERY_SELECTION_REPORT_INTEGRATION_ENV_VAR = 'OM_INTEGRATION_DISCOVERY_SELECTION_REPORT'

export function normalizePath(filePath: string): string {
  return filePath.split(path.sep).join('/')
}

function normalizeModuleId(moduleId: string): string {
  return moduleId.trim().toLowerCase()
}

function normalizeSpecPath(specPath: string): string {
  return specPath.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
}

export function parseIntegrationModuleList(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(',').map(normalizeModuleId).filter(Boolean))
}

export function parseIntegrationSpecList(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(',').map(normalizeSpecPath).filter(Boolean))
}

export function filterIntegrationSpecsForPaths<T extends Pick<IntegrationSpecDiscoveryItem, 'path'>>(
  specs: T[],
  specPaths: Set<string>,
): T[] {
  if (specPaths.size === 0) return specs
  const normalizedSpecPaths = new Set(Array.from(specPaths, normalizeSpecPath).filter(Boolean))
  if (normalizedSpecPaths.size === 0) return specs
  return specs.filter((spec) => normalizedSpecPaths.has(normalizeSpecPath(spec.path)))
}

export function filterIntegrationSpecsForModules<T extends Pick<IntegrationSpecDiscoveryItem, 'moduleName' | 'requiredModules'>>(
  specs: T[],
  modules: Set<string>,
): T[] {
  if (modules.size === 0) return specs
  return specs.filter((spec) => {
    if (spec.moduleName === null) return true
    if (modules.has(normalizeModuleId(spec.moduleName))) return true
    return spec.requiredModules.some((moduleId) => modules.has(normalizeModuleId(moduleId)))
  })
}

function isEnterpriseModulesEnabled(): boolean {
  const rawValue = process.env.OM_ENABLE_ENTERPRISE_MODULES?.trim().toLowerCase()
  return rawValue === 'true' || rawValue === '1' || rawValue === 'yes' || rawValue === 'on'
}

function isAppOnlyDiscoveryEnabled(): boolean {
  const rawValue = process.env[APP_ONLY_INTEGRATION_ENV_VAR]?.trim().toLowerCase()
  return rawValue === 'true' || rawValue === '1' || rawValue === 'yes' || rawValue === 'on'
}

function isMetadataFilteringDisabled(): boolean {
  const rawValue = process.env[SKIP_METADATA_FILTERS_INTEGRATION_ENV_VAR]?.trim().toLowerCase()
  return rawValue === 'true' || rawValue === '1' || rawValue === 'yes' || rawValue === 'on'
}

export function isAppOwnedIntegrationSpecPath(relativePath: string): boolean {
  return !normalizePath(relativePath).split('/').includes('node_modules')
}

function writeDiscoverySelectionReport(projectRoot: string, files: readonly IntegrationSpecDiscoveryItem[]): void {
  const reportFile = process.env[DISCOVERY_SELECTION_REPORT_INTEGRATION_ENV_VAR]?.trim()
  if (!reportFile) return
  writeFileSync(reportFile, JSON.stringify({ projectRoot, paths: files.map((file) => file.path) }))
}

function collectNamedDirectories(rootPath: string, directoryName: string): string[] {
  let entries
  try {
    entries = readdirSync(rootPath, { withFileTypes: true, encoding: 'utf8' })
  } catch {
    return []
  }

  const collected: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (DISCOVERY_IGNORED_DIRS.has(entry.name)) continue
    const absolutePath = path.join(rootPath, entry.name)
    if (entry.name === directoryName) {
      collected.push(absolutePath)
    }
    collected.push(...collectNamedDirectories(absolutePath, directoryName))
  }
  return collected
}

function collectSpecFilesFromDirectory(directoryPath: string): string[] {
  let entries
  try {
    entries = readdirSync(directoryPath, { withFileTypes: true, encoding: 'utf8' })
  } catch {
    return []
  }

  const collected: string[] = []
  for (const entry of entries) {
    const absolutePath = path.join(directoryPath, entry.name)
    if (entry.isDirectory()) {
      collected.push(...collectSpecFilesFromDirectory(absolutePath))
      continue
    }
    if (entry.isFile() && entry.name.endsWith('.spec.ts')) {
      collected.push(absolutePath)
    }
  }
  return collected
}

function collectDirectDirectoryNames(directoryPath: string): string[] {
  let entries
  try {
    entries = readdirSync(directoryPath, { withFileTypes: true, encoding: 'utf8' })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
}

function collectModuleIdsFromModulesRoot(modulesRoot: string, enabledModules: Set<string>): void {
  for (const moduleName of collectDirectDirectoryNames(modulesRoot)) {
    enabledModules.add(normalizeModuleId(moduleName))
  }
}

function readModuleEntry(element: ts.Expression): WmsModuleRegistration[] {
  if (!ts.isObjectLiteralExpression(element)) return []
  const fields = new Map(element.properties.flatMap((property) => (
    ts.isPropertyAssignment(property)
    && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
    && ts.isStringLiteralLike(property.initializer)
      ? [[property.name.text, property.initializer.text] as const]
      : []
  )))
  const id = fields.get('id')
  return id ? [{ id, from: fields.get('from'), locator: fields.get('locator'), packageName: fields.get('packageName') }] : []
}

function isPushOntoVariable(node: ts.Node, variableName: string): node is ts.CallExpression {
  return ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === 'push'
    && ts.isIdentifier(node.expression.expression)
    && node.expression.expression.text === variableName
}

/**
 * Module ids a registry file declares for `variableName`: the entries of its array
 * literal initializer and, with `includePushes`, every `variableName.push({ id })` call.
 * Pushes are usually conditional (enterprise or env-gated modules), so including them
 * yields an upper bound of what the app can register, never narrower than the runtime set.
 */
function readDeclaredModulesFromConfig(
  registryPath: string,
  options: { variableName?: string; includePushes?: boolean; optional?: boolean } = {},
): WmsModuleRegistration[] {
  const variableName = options.variableName ?? 'enabledModules'
  if (options.optional && !existsSync(registryPath)) return []
  const source = readFileSync(registryPath, 'utf8')
  const sourceFile = ts.createSourceFile(
    registryPath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )

  const declared: WmsModuleRegistration[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isVariableStatement(node.parent.parent)
      && node.parent.parent.parent === sourceFile
      && ts.isIdentifier(node.name)
      && node.name.text === variableName
      && node.initializer
      && ts.isArrayLiteralExpression(node.initializer)
    ) {
      declared.push(...node.initializer.elements.flatMap(readModuleEntry))
    }
    if (options.includePushes && isPushOntoVariable(node, variableName)) {
      declared.push(...node.arguments.flatMap(readModuleEntry))
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return declared
}

function resolveTestAppRoot(): string | null {
  const configuredTestAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  return configuredTestAppRoot ? path.resolve(configuredTestAppRoot) : null
}

/**
 * In a CJS Playwright config, `require('../resolver')` runs through Playwright's
 * pirates CJS hook, which also transforms symlinked `"type": "module"` workspace
 * packages (`packages/shared/dist/lib/modules/renamed-modules.js`) into CJS and
 * poisons subsequent ESM imports from `.spec.ts` files inside `"type": "module"`
 * packages (e.g. `TC-CRM-8802`). Resolve `modules.ts` in a clean ESM subprocess
 * so Playwright never transforms those workspace packages as CommonJS.
 */
function readEnabledModulesFromConfigInSubprocess(configPath: string, projectRoot: string): WmsModuleRegistration[] {
  const resolverPath = require.resolve('../resolver')
  const distResolverPath = resolverPath.endsWith('.js')
    ? resolverPath
    : path.resolve(path.dirname(resolverPath), '../../dist/lib/resolver.js')
  const script = [
    "import { pathToFileURL } from 'node:url'",
    'const { readEnabledModulesFromConfig } = await import(pathToFileURL(process.argv[1]).href)',
    'process.stdout.write(JSON.stringify(readEnabledModulesFromConfig(process.argv[2])))',
  ].join('\n')
  const args = existsSync(distResolverPath)
    ? ['--input-type=module', '-e', script, distResolverPath, configPath]
    : ['--import', pathToFileURL(require.resolve('tsx')).href, '--input-type=module', '-e', script, resolverPath, configPath]
  const output = execFileSync(process.execPath, args, {
    cwd: projectRoot,
    env: process.env,
    encoding: 'utf8',
  })
  return JSON.parse(output) as WmsModuleRegistration[]
}

/**
 * The active app registrations drive dependency filtering. The declarations also
 * include inactive branches and official modules for filtering spec ownership.
 */
function resolveTestAppModuleSelection(projectRoot: string, testAppRoot: string): { enabled: Set<string>; possible: Set<string> } {
  const isCommonJs = typeof require === 'function'
  const loadModule = isCommonJs ? require : createRequire(path.join(projectRoot, 'package.json'))
  const moduleRoot = isCommonJs ? '..' : '@open-mercato/cli/lib'
  const { inferLegacyWmsIntegrations }: typeof import('../legacy-wms-integrations') = loadModule(`${moduleRoot}/legacy-wms-integrations`)
  const configPath = path.join(testAppRoot, 'src', 'modules.ts')
  const enabled = isCommonJs && !process.env.JEST_WORKER_ID
    ? readEnabledModulesFromConfigInSubprocess(configPath, projectRoot)
    : (loadModule(`${moduleRoot}/resolver`) as typeof import('../resolver')).readEnabledModulesFromConfig(configPath)
  const declared = new Set([
    ...readDeclaredModulesFromConfig(configPath, { includePushes: true }),
    ...readDeclaredModulesFromConfig(path.join(testAppRoot, 'src', 'official-modules.generated.ts'), {
      variableName: 'officialModuleEntries', includePushes: true, optional: true,
    }),
  ].map(({ id }) => normalizeModuleId(id)))
  const corePackage = path.join(testAppRoot, 'node_modules', '@open-mercato', 'core')
  const compiledModules = path.join(corePackage, 'dist', 'modules')
  const coreModules = existsSync(compiledModules) ? compiledModules : path.join(corePackage, 'src', 'modules')
  const legacy = inferLegacyWmsIntegrations(
    enabled,
    (id) => declared.has(id),
    (id) => existsSync(path.join(corePackage, 'package.json'))
      && ['index.ts', 'index.js'].some((file) => existsSync(path.join(coreModules, id, file))),
  )
  return {
    enabled: new Set([...enabled, ...legacy].map(({ id }) => normalizeModuleId(id))),
    possible: new Set([...declared, ...legacy.map(({ id }) => id)]),
  }
}

function resolveEnabledModuleIds(projectRoot: string): Set<string> {
  const enabledModules = new Set<string>()
  const appModulesRoot = path.join(projectRoot, 'src', 'modules')
  const appsRoot = path.join(projectRoot, 'apps')
  const packagesRoot = path.join(projectRoot, 'packages')
  const installedPackagesRoot = path.join(projectRoot, 'node_modules', '@open-mercato')
  const enterpriseEnabled = isEnterpriseModulesEnabled()

  // Standalone app: src/modules at project root
  collectModuleIdsFromModulesRoot(appModulesRoot, enabledModules)

  for (const appName of collectDirectDirectoryNames(appsRoot)) {
    const moduleRoot = path.join(appsRoot, appName, 'src', 'modules')
    collectModuleIdsFromModulesRoot(moduleRoot, enabledModules)
  }
  for (const packageName of collectDirectDirectoryNames(packagesRoot)) {
    if (packageName === 'enterprise' && !enterpriseEnabled) {
      continue
    }
    const moduleRoot = path.join(packagesRoot, packageName, 'src', 'modules')
    collectModuleIdsFromModulesRoot(moduleRoot, enabledModules)
  }
  // Standalone app: installed @open-mercato packages in node_modules
  for (const packageName of collectDirectDirectoryNames(installedPackagesRoot)) {
    if (packageName === 'enterprise' && !enterpriseEnabled) {
      continue
    }
    const moduleRoot = path.join(installedPackagesRoot, packageName, 'src', 'modules')
    collectModuleIdsFromModulesRoot(moduleRoot, enabledModules)
  }
  const createAppTemplateModulesRoot = path.join(projectRoot, 'packages', 'create-app', 'template', 'src', 'modules')
  collectModuleIdsFromModulesRoot(createAppTemplateModulesRoot, enabledModules)

  return enabledModules
}

function extractModuleNameFromIntegrationPath(relativePath: string): string | null {
  const segments = normalizePath(relativePath).split('/')
  const integrationDirectoryIndex = segments.indexOf(MODULE_INTEGRATION_DIRECTORY_NAME)
  if (integrationDirectoryIndex <= 0) {
    return null
  }
  const moduleSegment = segments[integrationDirectoryIndex - 1]
  return moduleSegment && moduleSegment.length > 0 ? moduleSegment : null
}

/**
 * The module a spec belongs to: the directory directly under the closest `modules/`
 * ancestor of `__integration__`, provided that directory is a real module (it ships an
 * `index.ts`/`index.js`). Returns null for specs outside a module, e.g. `packages/ui`.
 */
function resolveOwningModuleId(projectRoot: string, relativeSpecPath: string): string | null {
  const segments = normalizePath(relativeSpecPath).split('/')
  const integrationDirectoryIndex = segments.indexOf(MODULE_INTEGRATION_DIRECTORY_NAME)
  if (integrationDirectoryIndex <= 0) return null
  const modulesSegmentIndex = segments.lastIndexOf('modules', integrationDirectoryIndex - 1)
  if (modulesSegmentIndex === -1 || modulesSegmentIndex + 1 >= integrationDirectoryIndex) return null
  const moduleRoot = path.join(projectRoot, ...segments.slice(0, modulesSegmentIndex + 2))
  const isRealModule = ['index.ts', 'index.js'].some((fileName) => existsSync(path.join(moduleRoot, fileName)))
  return isRealModule ? normalizeModuleId(segments[modulesSegmentIndex + 1]) : null
}

function resolveOverlayRootPath(): string {
  const configured = process.env.OM_INTEGRATION_OVERLAY_ROOT?.trim()
  if (!configured) {
    return DEFAULT_OVERLAY_ROOT
  }
  return configured.replace(/\/+$/, '')
}

function isOverlayIntegrationPath(relativePath: string, overlayRoot: string): boolean {
  return normalizePath(relativePath).startsWith(`${normalizePath(overlayRoot)}/`)
}

function extractStringArrayFromSource(source: string, keys: readonly string[]): string[] {
  const collected = new Set<string>()
  for (const key of keys) {
    const keyPattern = new RegExp(`${key}\\s*:\\s*\\[([\\s\\S]*?)\\]`, 'm')
    const keyMatch = source.match(keyPattern)
    if (!keyMatch?.[1]) continue
    const valuesPattern = /['"`]([a-zA-Z0-9_.-]+)['"`]/g
    for (const valueMatch of keyMatch[1].matchAll(valuesPattern)) {
      const value = String(valueMatch[1] ?? '').trim()
      if (value) {
        collected.add(value)
      }
    }
  }
  return Array.from(collected)
}

function extractDependencyListFromSource(source: string, includeOptional: boolean): string[] {
  const keys = includeOptional ? INTEGRATION_META_ALL_DEPENDENCY_KEYS : INTEGRATION_META_DEPENDENCY_KEYS
  return extractStringArrayFromSource(source, keys).map(normalizeModuleId)
}

function extractRequiredEnvVarsFromSource(source: string): string[] {
  return extractStringArrayFromSource(source, INTEGRATION_META_REQUIRED_ENV_KEYS)
}

function extractRequiredAnyEnvVarsFromSource(source: string): string[] {
  return extractStringArrayFromSource(source, INTEGRATION_META_REQUIRED_ANY_ENV_KEYS)
}

function readDependenciesFromMetadataFile(absolutePath: string, includeOptional: boolean): string[] {
  try {
    return extractDependencyListFromSource(readFileSync(absolutePath, 'utf8'), includeOptional)
  } catch {
    return []
  }
}

function readRequiredEnvVarsFromMetadataFile(absolutePath: string): string[] {
  try {
    return extractRequiredEnvVarsFromSource(readFileSync(absolutePath, 'utf8'))
  } catch {
    return []
  }
}

function readRequiredAnyEnvVarsFromMetadataFile(absolutePath: string): string[] {
  try {
    return extractRequiredAnyEnvVarsFromSource(readFileSync(absolutePath, 'utf8'))
  } catch {
    return []
  }
}

function resolveIntegrationRootDirectory(relativeSpecPath: string): string | null {
  const segments = normalizePath(relativeSpecPath).split('/')
  const integrationDirectoryIndex = segments.indexOf(MODULE_INTEGRATION_DIRECTORY_NAME)
  if (integrationDirectoryIndex === -1) {
    return null
  }
  return segments.slice(0, integrationDirectoryIndex + 1).join('/')
}

export function resolveModuleDependenciesForSpec(
  projectRoot: string,
  relativeSpecPath: string,
  { includeOptional = false }: { includeOptional?: boolean } = {},
): string[] {
  const requiredModules = new Set<string>()
  const normalizedSpecPath = normalizePath(relativeSpecPath)
  const absoluteSpecPath = path.join(projectRoot, normalizedSpecPath)
  const integrationRoot = resolveIntegrationRootDirectory(normalizedSpecPath)

  if (integrationRoot) {
    const relativeDirectory = normalizePath(path.dirname(normalizedSpecPath))
    const integrationRootAbsolute = path.join(projectRoot, integrationRoot)
    const directoryAbsolute = path.join(projectRoot, relativeDirectory)
    const relativeFromIntegrationRoot = normalizePath(path.relative(integrationRootAbsolute, directoryAbsolute))
    const pathSegments = relativeFromIntegrationRoot === '.'
      ? []
      : relativeFromIntegrationRoot.split('/').filter(Boolean)

    let currentDirectory = integrationRootAbsolute
    const traversal = [currentDirectory, ...pathSegments.map((segment) => {
      currentDirectory = path.join(currentDirectory, segment)
      return currentDirectory
    })]

    for (const directoryPath of traversal) {
      for (const metadataFileName of INTEGRATION_META_FILE_NAMES) {
        const metadataPath = path.join(directoryPath, metadataFileName)
        readDependenciesFromMetadataFile(metadataPath, includeOptional).forEach((dependency) => requiredModules.add(dependency))
      }
    }
  }

  readDependenciesFromMetadataFile(absoluteSpecPath, includeOptional).forEach((dependency) => requiredModules.add(dependency))
  const specFileName = path.basename(normalizedSpecPath, '.spec.ts')
  const perTestMetadataPath = path.join(path.dirname(absoluteSpecPath), `${specFileName}.meta.ts`)
  readDependenciesFromMetadataFile(perTestMetadataPath, includeOptional).forEach((dependency) => requiredModules.add(dependency))

  return Array.from(requiredModules)
}

function resolveRequiredEnvVarsForSpec(projectRoot: string, relativeSpecPath: string): string[] {
  const requiredEnvVars = new Set<string>()
  const normalizedSpecPath = normalizePath(relativeSpecPath)
  const absoluteSpecPath = path.join(projectRoot, normalizedSpecPath)
  const integrationRoot = resolveIntegrationRootDirectory(normalizedSpecPath)

  if (integrationRoot) {
    const relativeDirectory = normalizePath(path.dirname(normalizedSpecPath))
    const integrationRootAbsolute = path.join(projectRoot, integrationRoot)
    const directoryAbsolute = path.join(projectRoot, relativeDirectory)
    const relativeFromIntegrationRoot = normalizePath(path.relative(integrationRootAbsolute, directoryAbsolute))
    const pathSegments = relativeFromIntegrationRoot === '.'
      ? []
      : relativeFromIntegrationRoot.split('/').filter(Boolean)

    let currentDirectory = integrationRootAbsolute
    const traversal = [currentDirectory, ...pathSegments.map((segment) => {
      currentDirectory = path.join(currentDirectory, segment)
      return currentDirectory
    })]

    for (const directoryPath of traversal) {
      for (const metadataFileName of INTEGRATION_META_FILE_NAMES) {
        const metadataPath = path.join(directoryPath, metadataFileName)
        readRequiredEnvVarsFromMetadataFile(metadataPath).forEach((envVar) => requiredEnvVars.add(envVar))
      }
    }
  }

  readRequiredEnvVarsFromMetadataFile(absoluteSpecPath).forEach((envVar) => requiredEnvVars.add(envVar))
  const specFileName = path.basename(normalizedSpecPath, '.spec.ts')
  const perTestMetadataPath = path.join(path.dirname(absoluteSpecPath), `${specFileName}.meta.ts`)
  readRequiredEnvVarsFromMetadataFile(perTestMetadataPath).forEach((envVar) => requiredEnvVars.add(envVar))

  return Array.from(requiredEnvVars)
}

function resolveRequiredAnyEnvVarsForSpec(projectRoot: string, relativeSpecPath: string): string[] {
  const requiredAnyEnvVars = new Set<string>()
  const normalizedSpecPath = normalizePath(relativeSpecPath)
  const absoluteSpecPath = path.join(projectRoot, normalizedSpecPath)
  const integrationRoot = resolveIntegrationRootDirectory(normalizedSpecPath)

  if (integrationRoot) {
    const relativeDirectory = normalizePath(path.dirname(normalizedSpecPath))
    const integrationRootAbsolute = path.join(projectRoot, integrationRoot)
    const directoryAbsolute = path.join(projectRoot, relativeDirectory)
    const relativeFromIntegrationRoot = normalizePath(path.relative(integrationRootAbsolute, directoryAbsolute))
    const pathSegments = relativeFromIntegrationRoot === '.'
      ? []
      : relativeFromIntegrationRoot.split('/').filter(Boolean)

    let currentDirectory = integrationRootAbsolute
    const traversal = [currentDirectory, ...pathSegments.map((segment) => {
      currentDirectory = path.join(currentDirectory, segment)
      return currentDirectory
    })]

    for (const directoryPath of traversal) {
      for (const metadataFileName of INTEGRATION_META_FILE_NAMES) {
        const metadataPath = path.join(directoryPath, metadataFileName)
        readRequiredAnyEnvVarsFromMetadataFile(metadataPath).forEach((envVar) => requiredAnyEnvVars.add(envVar))
      }
    }
  }

  readRequiredAnyEnvVarsFromMetadataFile(absoluteSpecPath).forEach((envVar) => requiredAnyEnvVars.add(envVar))
  const specFileName = path.basename(normalizedSpecPath, '.spec.ts')
  const perTestMetadataPath = path.join(path.dirname(absoluteSpecPath), `${specFileName}.meta.ts`)
  readRequiredAnyEnvVarsFromMetadataFile(perTestMetadataPath).forEach((envVar) => requiredAnyEnvVars.add(envVar))

  return Array.from(requiredAnyEnvVars)
}

function isEnvironmentVariableConfigured(name: string): boolean {
  const value = process.env[name]
  return typeof value === 'string' && value.trim().length > 0
}

export const MONOREPO_INTEGRATION_IGNORED_DIRECTORIES = [
  'apps/mercato/.mercato',
  '.claude',
  '.codex',
  '.ai/tmp',
  '.ai/cezar',
  // The standalone template mirrors the app's specs in its own test suite.
  'packages/create-app/template',
]

export function discoverMonorepoIntegrationSpecFiles(projectRoot: string): IntegrationSpecDiscoveryItem[] {
  const legacyRoot = path.join(projectRoot, '.ai', 'qa', 'tests', '__legacy_disabled__')
  return discoverIntegrationSpecFiles(projectRoot, legacyRoot)
    .filter(({ path: specPath }) =>
      !MONOREPO_INTEGRATION_IGNORED_DIRECTORIES.some((directory) => specPath.startsWith(`${directory}/`)))
}

export function discoverIntegrationSpecFiles(
  projectRoot: string,
  legacyIntegrationRoot: string,
  options: { onExcluded?: (entry: { path: string; reason: string; details: string[] }) => void } = {},
): IntegrationSpecDiscoveryItem[] {
  const discoveredByPath = new Map<string, IntegrationSpecDiscoveryItem>()
  const overlayRoot = resolveOverlayRootPath()
  const enterpriseEnabled = isEnterpriseModulesEnabled()
  const appOnly = isAppOnlyDiscoveryEnabled()
  const discoveryRoots = [
    path.join(projectRoot, 'src', 'modules'),
    path.join(projectRoot, 'apps'),
    path.join(projectRoot, 'packages'),
    ...(appOnly ? [] : [path.join(projectRoot, 'node_modules', '@open-mercato')]),
  ]

  for (const specFile of collectSpecFilesFromDirectory(legacyIntegrationRoot)) {
    const relativePath = normalizePath(path.relative(projectRoot, specFile))
    discoveredByPath.set(relativePath, {
      path: relativePath,
      moduleName: extractModuleNameFromIntegrationPath(relativePath),
      isOverlay: isOverlayIntegrationPath(relativePath, overlayRoot),
      requiredModules: resolveModuleDependenciesForSpec(projectRoot, relativePath),
      requiredEnvVars: resolveRequiredEnvVarsForSpec(projectRoot, relativePath),
      requiredAnyEnvVars: resolveRequiredAnyEnvVarsForSpec(projectRoot, relativePath),
    })
  }

  for (const root of discoveryRoots) {
    for (const integrationDirectory of collectNamedDirectories(root, MODULE_INTEGRATION_DIRECTORY_NAME)) {
      for (const specFile of collectSpecFilesFromDirectory(integrationDirectory)) {
        const relativePath = normalizePath(path.relative(projectRoot, specFile))
        discoveredByPath.set(relativePath, {
          path: relativePath,
          moduleName: extractModuleNameFromIntegrationPath(relativePath),
          isOverlay: isOverlayIntegrationPath(relativePath, overlayRoot),
          requiredModules: resolveModuleDependenciesForSpec(projectRoot, relativePath),
          requiredEnvVars: resolveRequiredEnvVarsForSpec(projectRoot, relativePath),
          requiredAnyEnvVars: resolveRequiredAnyEnvVarsForSpec(projectRoot, relativePath),
        })
      }
    }
  }

  const discovered = Array.from(discoveredByPath.values())
    .filter((file) => !appOnly || isAppOwnedIntegrationSpecPath(file.path))
  if (isMetadataFilteringDisabled()) {
    const selected = discovered.sort((left, right) => left.path.localeCompare(right.path))
    writeDiscoverySelectionReport(projectRoot, selected)
    return selected
  }
  const testAppRoot = resolveTestAppRoot()
  const testAppModules = testAppRoot ? resolveTestAppModuleSelection(projectRoot, testAppRoot) : null
  const enabledModules = testAppModules?.enabled ?? resolveEnabledModuleIds(projectRoot)
  const enabledModuleNames = new Set<string>()
  for (const file of discovered) {
    if (!file.isOverlay && file.moduleName) {
      enabledModuleNames.add(file.moduleName)
    }
  }

  const exclude = (file: IntegrationSpecDiscoveryItem, reason: string, details: string[] = []): false => {
    options.onExcluded?.({ path: file.path, reason, details })
    return false
  }

  const selected = discovered
    .filter((file) => {
      const missingModules = file.requiredModules.filter((moduleId) => !enabledModules.has(normalizeModuleId(moduleId)))
      if (missingModules.length > 0) {
        return exclude(file, 'required-modules-disabled', missingModules)
      }
      if (testAppModules && !file.isOverlay) {
        const owningModuleId = resolveOwningModuleId(projectRoot, file.path)
        if (owningModuleId && !testAppModules.possible.has(owningModuleId)) {
          return exclude(file, 'owning-module-disabled', [owningModuleId])
        }
      }
      const missingEnvVars = file.requiredEnvVars.filter((envVar) => !isEnvironmentVariableConfigured(envVar))
      if (missingEnvVars.length > 0) {
        return exclude(file, 'required-environment-missing', missingEnvVars)
      }
      if (
        file.requiredAnyEnvVars.length > 0 &&
        !file.requiredAnyEnvVars.some((envVar) => isEnvironmentVariableConfigured(envVar))
      ) {
        return exclude(file, 'required-any-environment-missing', file.requiredAnyEnvVars)
      }
      if (!file.isOverlay) {
        return true
      }
      if (!enterpriseEnabled) {
        return exclude(file, 'enterprise-disabled')
      }
      if (!file.moduleName) {
        return true
      }
      if (enabledModuleNames.has(file.moduleName)) {
        return true
      }
      return enabledModules.has(normalizeModuleId(file.moduleName))
        || exclude(file, 'overlay-module-disabled', [file.moduleName])
    })
    .sort((left, right) => left.path.localeCompare(right.path))
  writeDiscoverySelectionReport(projectRoot, selected)
  return selected
}
