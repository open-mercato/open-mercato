import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CREATE_APP_TEMPLATE_PREFIX = 'packages/create-app/template/'
const INTEGRATION_DIR_PATTERN = /(?:^|\/)__integration__\//
const WORKSPACE_DIR_PATTERN = /^(packages|apps)\/([^/]+)(?:\/|$)/
const TEST_FILE_PATTERN = /\.test\.tsx?$/
const GUARD_TEST_FILE_PATTERN = /\.guard\.test\.tsx?$/
const DISK_SCAN_PATTERN =
  /\b(?:readFileSync|readdirSync|globSync|readFile|readdir|opendir|glob)\s*\(|\bfs\.promises\b|['"](?:node:)?fs\/promises['"]/
const MKDTEMP_PATTERN = /\bmkdtemp(?:Sync)?\b/
const REPO_ANCHOR_PATTERN = /\b__dirname\b|\bimport\.meta\.(?:url|dirname)\b|\bprocess\.cwd\(\)/
const MODULE_PATH_PATTERN = /^src\/modules\/([^/]+)\//
const IGNORED_SCAN_DIRS = new Set(['node_modules', 'dist', 'generated', '.turbo', '__integration__'])

const ROOT_UNIT_TEST_INFRA_FILES = new Set([
  'package.json',
  'yarn.lock',
  '.yarnrc.yml',
  'turbo.json',
  'jest.config.base.cjs',
  'jest.setup.ts',
  'jest.dom.setup.ts',
  'scripts/jest-mikroorm-transformer.cjs',
  'scripts/jest-typescript-resolver.cjs',
])
const ROOT_TSCONFIG_PATTERN = /^tsconfig(?:\.[^/]+)?\.json$/

/**
 * A workspace `package.json` is deliberately absent: dependency changes also change the root
 * `yarn.lock`, which already selects the full suite. A lone `package.json` edit (a script, an
 * `exports` entry) runs the workspace's manifest probe tests (see `findManifestProbeTests`)
 * plus the tests related to the other changed files.
 */
const FULL_TEST_TRIGGER_PATTERNS: readonly RegExp[] = [
  /^jest\.config\.[^/]+$/,
  /^jest\..*setup[^/]*$/,
  /^tsconfig[^/]*\.json$/,
]

/**
 * Packed/tarball smoke tests whose imports live inside child-process scripts rather than
 * static module graphs, and whose dependency direction points opposite to the workspace
 * that hosts the test (for example, `shared` depends on `search-token-provider-postgres`
 * and `kms-driver-vault`, so changing `shared` or `kms-driver-vault` alone would otherwise
 * skip a smoke test hosted in `search-token-provider-postgres`).
 */
const CROSS_WORKSPACE_PACKED_TESTS: readonly {
  workspaceDir: string
  testPath: string
  triggerWorkspaces: readonly string[]
}[] = [
  {
    workspaceDir: 'packages/search-token-provider-postgres',
    testPath: 'src/__tests__/packed.smoke.test.ts',
    triggerWorkspaces: [
      'packages/search-token-provider-postgres',
      'packages/kms-driver-vault',
      'packages/shared',
    ],
  },
]

export type JestWorkspaceRun = {
  workspaceDir: string
  packageName: string
  mode: 'full' | 'related'
  files: string[]
  areaModulePaths: string[]
  guardTestPaths: string[]
  extraRoots: string[]
  forceExit: boolean
}

export type NonJestWorkspaceRun = {
  workspaceDir: string
  packageName: string
}

export type UnitTestPlan = {
  fullSuite: boolean
  jestRuns: JestWorkspaceRun[]
  nonJestWorkspaces: NonJestWorkspaceRun[]
}

export type PlanRelatedUnitTestsInput = {
  repoRoot: string
  changedFiles: readonly string[]
  areaModules?: readonly string[]
  onlyWorkspace?: string
}

type DiscoveredWorkspace = {
  workspaceDir: string
  packageName: string
  hasJestConfig: boolean
  packageDeps: string[]
  jestConfigContent: string | null
}

const TEST_MATCH_BLOCK_PATTERN = /\btestMatch\s*:\s*\[([\s\S]*?)\]/
const QUOTED_STRING_PATTERN = /'([^']*)'|"([^"]*)"|`([^`]*)`/g

export function isTestMatchAnchoredToRootDir(jestConfigContent: string | null): boolean {
  if (!jestConfigContent) return false
  if (/\btestRegex\s*:/.test(jestConfigContent)) return false
  const block = TEST_MATCH_BLOCK_PATTERN.exec(jestConfigContent)
  if (!block) return false
  const withoutComments = block[1].replace(/\/\/[^\n]*/g, '')
  const entries: string[] = []
  QUOTED_STRING_PATTERN.lastIndex = 0
  let match = QUOTED_STRING_PATTERN.exec(withoutComments)
  while (match) {
    entries.push(match[1] ?? match[2] ?? match[3] ?? '')
    match = QUOTED_STRING_PATTERN.exec(withoutComments)
  }
  return entries.length > 0 && entries.every((entry) => entry.startsWith('<rootDir>/'))
}

function collectTransitiveDependencies(
  workspaceDir: string,
  consumersByWorkspace: Map<string, Set<string>>,
): Set<string> {
  const dependenciesByWorkspace = new Map<string, Set<string>>()
  for (const [dependencyDir, consumers] of consumersByWorkspace) {
    for (const consumerDir of consumers) {
      let dependencies = dependenciesByWorkspace.get(consumerDir)
      if (!dependencies) {
        dependencies = new Set<string>()
        dependenciesByWorkspace.set(consumerDir, dependencies)
      }
      dependencies.add(dependencyDir)
    }
  }
  const visited = new Set<string>()
  const queue = [workspaceDir]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const dependencyDir of dependenciesByWorkspace.get(current) ?? []) {
      if (dependencyDir === workspaceDir || visited.has(dependencyDir)) continue
      visited.add(dependencyDir)
      queue.push(dependencyDir)
    }
  }
  return visited
}

function sourceRootFor(repoRoot: string, workspaceDir: string): string {
  const srcDir = path.join(repoRoot, workspaceDir, 'src')
  return fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory() ? `${workspaceDir}/src` : workspaceDir
}

function compareStrings(a: string, b: string): number {
  return a.localeCompare(b)
}

function normalizePath(file: string): string {
  return file.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
}

export function isRootUnitTestInfraPath(file: string): boolean {
  const normalized = normalizePath(file)
  if (!normalized) return false
  if (ROOT_UNIT_TEST_INFRA_FILES.has(normalized)) return true
  return ROOT_TSCONFIG_PATTERN.test(normalized)
}

export function isIgnoredForUnitTests(file: string): boolean {
  const normalized = normalizePath(file)
  if (!normalized) return true
  if (normalized.startsWith('apps/docs/')) return true
  if (normalized.startsWith('.ai/')) return true
  if (normalized.toLowerCase().endsWith('.md')) return true
  if (
    !normalized.startsWith(CREATE_APP_TEMPLATE_PREFIX) &&
    INTEGRATION_DIR_PATTERN.test(normalized)
  ) {
    return true
  }
  return false
}

export function workspaceDirForFile(file: string): string | null {
  const normalized = normalizePath(file)
  const match = WORKSPACE_DIR_PATTERN.exec(normalized)
  if (!match) return null
  return `${match[1]}/${match[2]}`
}

export function isWorkspaceFullTestTrigger(relativePathInWorkspace: string): boolean {
  const normalized = normalizePath(relativePathInWorkspace)
  if (!normalized) return false
  return FULL_TEST_TRIGGER_PATTERNS.some((pattern) => pattern.test(normalized))
}

function extractDependencyNames(parsed: Record<string, unknown>): string[] {
  const deps = new Set<string>()
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
    const record = parsed[field]
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue
    for (const key of Object.keys(record as Record<string, unknown>)) {
      if (key.trim().length > 0) deps.add(key.trim())
    }
  }
  return [...deps]
}

function discoverWorkspaces(repoRoot: string): Map<string, DiscoveredWorkspace> {
  const workspaces = new Map<string, DiscoveredWorkspace>()

  for (const group of ['packages', 'apps'] as const) {
    const groupDir = path.join(repoRoot, group)
    if (!fs.existsSync(groupDir)) continue

    const entries = fs.readdirSync(groupDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const workspaceDir = `${group}/${entry.name}`
      const packageJsonPath = path.join(repoRoot, workspaceDir, 'package.json')
      if (!fs.existsSync(packageJsonPath)) continue

      let packageName = workspaceDir
      let packageDeps: string[] = []
      try {
        const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as Record<string, unknown>
        if (typeof parsed.name === 'string' && parsed.name.trim().length > 0) {
          packageName = parsed.name.trim()
        }
        packageDeps = extractDependencyNames(parsed)
      } catch {
        // Fall back to workspaceDir if package.json cannot be parsed.
      }

      const jestConfigPath = path.join(repoRoot, workspaceDir, 'jest.config.cjs')
      const hasJestConfig = fs.existsSync(jestConfigPath)
      let jestConfigContent: string | null = null
      if (hasJestConfig) {
        try {
          jestConfigContent = fs.readFileSync(jestConfigPath, 'utf8')
        } catch {
          jestConfigContent = null
        }
      }

      workspaces.set(workspaceDir, {
        workspaceDir,
        packageName,
        hasJestConfig,
        packageDeps,
        jestConfigContent,
      })
    }
  }

  return workspaces
}

function buildWorkspaceConsumerGraph(
  workspaces: Map<string, DiscoveredWorkspace>,
): Map<string, Set<string>> {
  const workspaceByPackageName = new Map<string, string>()
  for (const [workspaceDir, workspace] of workspaces) {
    workspaceByPackageName.set(workspace.packageName, workspaceDir)
  }

  const consumersByWorkspace = new Map<string, Set<string>>()
  const addConsumer = (depDir: string, consumerDir: string): void => {
    if (depDir === consumerDir || !workspaces.has(depDir)) return
    let consumers = consumersByWorkspace.get(depDir)
    if (!consumers) {
      consumers = new Set<string>()
      consumersByWorkspace.set(depDir, consumers)
    }
    consumers.add(consumerDir)
  }

  const workspacePathRefPattern = /(?:^|[^A-Za-z0-9_.-])(packages|apps)\/([A-Za-z0-9._-]+)(?:\/|['"`\s,)\]}]|$)/g
  const siblingPathRefPattern = /(?:^|[^.])\.\.\/([A-Za-z0-9._-]+)(?:\/|['"`\s,)\]}]|$)/g
  const scopedPkgRefPattern = /@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+/g

  for (const [consumerDir, workspace] of workspaces) {
    for (const depName of workspace.packageDeps) {
      const depDir = workspaceByPackageName.get(depName)
      if (depDir) addConsumer(depDir, consumerDir)
    }

    if (workspace.jestConfigContent) {
      const content = workspace.jestConfigContent
      const consumerGroup = consumerDir.split('/')[0]

      workspacePathRefPattern.lastIndex = 0
      let match = workspacePathRefPattern.exec(content)
      while (match) {
        addConsumer(`${match[1]}/${match[2]}`, consumerDir)
        match = workspacePathRefPattern.exec(content)
      }

      siblingPathRefPattern.lastIndex = 0
      match = siblingPathRefPattern.exec(content)
      while (match) {
        addConsumer(`${consumerGroup}/${match[1]}`, consumerDir)
        match = siblingPathRefPattern.exec(content)
      }

      scopedPkgRefPattern.lastIndex = 0
      match = scopedPkgRefPattern.exec(content)
      while (match) {
        const depDir = workspaceByPackageName.get(match[0])
        if (depDir) addConsumer(depDir, consumerDir)
        match = scopedPkgRefPattern.exec(content)
      }
    }
  }

  return consumersByWorkspace
}

function collectTransitiveConsumers(
  startWorkspaces: Iterable<string>,
  consumersByWorkspace: Map<string, Set<string>>,
): Set<string> {
  const visited = new Set<string>()
  const queue: string[] = []

  for (const workspaceDir of startWorkspaces) {
    if (!visited.has(workspaceDir)) {
      visited.add(workspaceDir)
      queue.push(workspaceDir)
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!
    const consumers = consumersByWorkspace.get(current)
    if (!consumers) continue
    for (const consumer of consumers) {
      if (!visited.has(consumer)) {
        visited.add(consumer)
        queue.push(consumer)
      }
    }
  }

  return visited
}

function loadRepoWideGuardPaths(repoRoot: string): Set<string> {
  const guardPaths = new Set<string>()
  const manifestPath = path.join(repoRoot, 'scripts', 'repo-wide-guards.mjs')
  if (!fs.existsSync(manifestPath)) return guardPaths

  let content: string
  try {
    content = fs.readFileSync(manifestPath, 'utf8')
  } catch {
    return guardPaths
  }

  const startIndex = content.indexOf('export const REPO_WIDE_GUARDS')
  if (startIndex === -1) return guardPaths
  const endIndex = content.indexOf('export const CROSS_PACKAGE_EXCEPTIONS', startIndex)
  const block = endIndex === -1 ? content.slice(startIndex) : content.slice(startIndex, endIndex)

  const tokenPattern = /\b(workspaceDir|path)\s*:\s*['"]([^'"]+)['"]/g
  let currentWorkspaceDir: string | null = null
  let match = tokenPattern.exec(block)
  while (match) {
    if (match[1] === 'workspaceDir') {
      currentWorkspaceDir = normalizePath(match[2])
    } else if (match[1] === 'path' && currentWorkspaceDir) {
      guardPaths.add(`${currentWorkspaceDir}/${normalizePath(match[2])}`)
    }
    match = tokenPattern.exec(block)
  }

  return guardPaths
}

function collectFilesUnderDir(dir: string, collected: string[], filePattern: RegExp): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    if (IGNORED_SCAN_DIRS.has(entry.name)) continue
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectFilesUnderDir(fullPath, collected, filePattern)
    } else if (filePattern.test(entry.name)) {
      collected.push(fullPath)
    }
  }
}

function collectTestFilesUnderDir(dir: string, collected: string[]): void {
  collectFilesUnderDir(dir, collected, TEST_FILE_PATTERN)
}

function collectTestFilesInNestedTestDirs(dir: string, collected: string[]): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    if (IGNORED_SCAN_DIRS.has(entry.name)) continue
    if (!entry.isDirectory()) continue
    const fullPath = path.join(dir, entry.name)
    if (entry.name === '__tests__') {
      collectTestFilesUnderDir(fullPath, collected)
    } else {
      collectTestFilesInNestedTestDirs(fullPath, collected)
    }
  }
}

export function findDiskScanningGuardTests(
  repoRoot: string,
  workspaceDir: string,
  changedFilesInWorkspace: readonly string[],
  repoWideGuardPaths?: ReadonlySet<string>,
): string[] {
  if (changedFilesInWorkspace.length === 0) return []

  const normalizedWorkspaceDir = normalizePath(workspaceDir).replace(/\/+$/, '')
  const workspaceRoot = path.join(repoRoot, normalizedWorkspaceDir)
  const excludedGuards = repoWideGuardPaths ?? loadRepoWideGuardPaths(repoRoot)
  const candidateFiles: string[] = []

  const rootTestsDir = path.join(workspaceRoot, 'src', '__tests__')
  if (fs.existsSync(rootTestsDir) && fs.statSync(rootTestsDir).isDirectory()) {
    collectTestFilesUnderDir(rootTestsDir, candidateFiles)
  }

  const modulesRootTestsDir = path.join(workspaceRoot, 'src', 'modules', '__tests__')
  if (fs.existsSync(modulesRootTestsDir) && fs.statSync(modulesRootTestsDir).isDirectory()) {
    collectTestFilesUnderDir(modulesRootTestsDir, candidateFiles)
  }

  const modulesDir = path.join(workspaceRoot, 'src', 'modules')
  const hasModulesDir = fs.existsSync(modulesDir) && fs.statSync(modulesDir).isDirectory()

  if (hasModulesDir) {
    const changedModules = new Set<string>()
    const prefix = `${normalizedWorkspaceDir}/`
    for (const rawFile of changedFilesInWorkspace) {
      let rel = normalizePath(rawFile)
      if (rel.startsWith(prefix)) rel = rel.slice(prefix.length)
      const match = MODULE_PATH_PATTERN.exec(rel)
      if (match) changedModules.add(match[1])
    }

    for (const mod of changedModules) {
      const modDir = path.join(modulesDir, mod)
      if (fs.existsSync(modDir) && fs.statSync(modDir).isDirectory()) {
        collectTestFilesInNestedTestDirs(modDir, candidateFiles)
      }
    }
  } else {
    const srcDir = path.join(workspaceRoot, 'src')
    if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
      collectTestFilesInNestedTestDirs(srcDir, candidateFiles)
    }
  }

  const guardTests = new Set<string>()
  for (const fullPath of candidateFiles) {
    const relPath = path.relative(workspaceRoot, fullPath).split(path.sep).join('/')
    const repoRelPath = `${normalizedWorkspaceDir}/${relPath}`
    if (excludedGuards.has(repoRelPath)) continue

    if (GUARD_TEST_FILE_PATTERN.test(path.basename(fullPath))) {
      guardTests.add(relPath)
      continue
    }

    let source: string
    try {
      source = fs.readFileSync(fullPath, 'utf8')
    } catch {
      continue
    }

    const scansDisk = DISK_SCAN_PATTERN.test(source)
    const onlyScansTempDirs = MKDTEMP_PATTERN.test(source) && !REPO_ANCHOR_PATTERN.test(source)
    if (scansDisk && !onlyScansTempDirs) {
      guardTests.add(relPath)
    }
  }

  return [...guardTests].sort(compareStrings)
}

const MANIFEST_PROBE_PATTERN =
  /['"`](?:node:)?child_process['"`]|\brequire\.resolve\s*\(|\bimport\.meta\.resolve\s*\(|['"`/]package\.json['"`]/

/**
 * Tests that resolve the workspace's own manifest at runtime (child-process export probes,
 * `require.resolve`, reading `package.json`) are invisible to Jest's import graph, so a
 * manifest-only edit selects them explicitly.
 */
export function findManifestProbeTests(repoRoot: string, workspaceDir: string): string[] {
  const workspaceRoot = path.join(repoRoot, normalizePath(workspaceDir).replace(/\/+$/, ''))
  const candidateFiles: string[] = []
  collectTestFilesUnderDir(path.join(workspaceRoot, 'src'), candidateFiles)
  const probes: string[] = []
  for (const fullPath of candidateFiles) {
    let source: string
    try {
      source = fs.readFileSync(fullPath, 'utf8')
    } catch {
      continue
    }
    if (MANIFEST_PROBE_PATTERN.test(source)) {
      probes.push(path.relative(workspaceRoot, fullPath).split(path.sep).join('/'))
    }
  }
  return probes.sort(compareStrings)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const SPECIFIER_QUOTE = `['"\`]`
const SPECIFIER_BODY = `[^'"\`\\n]*`
const SOURCE_EXTENSION = '\\.[cm]?[jt]sx?'

function readWorkspacePackageName(repoRoot: string, workspaceDir: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, workspaceDir, 'package.json'), 'utf8')) as { name?: unknown }
    return typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null
  } catch {
    return null
  }
}

export function deletedFileSpecifierPattern(deletedFile: string, repoRoot?: string): RegExp | null {
  const normalized = normalizePath(deletedFile)
  const segments = normalized.split('/')
  const fileName = segments[segments.length - 1] ?? ''
  const extension = path.extname(fileName)
  const stem = extension ? fileName.slice(0, -extension.length) : fileName
  if (!stem) return null
  const extensionSuffix = `(?:${SOURCE_EXTENSION}|${escapeRegExp(extension)})?`
  const quoted = (body: string): string => `${SPECIFIER_QUOTE}${body}${SPECIFIER_QUOTE}`

  if (stem !== 'index' || segments.length < 2) {
    return new RegExp(quoted(`${SPECIFIER_BODY}\\/${escapeRegExp(stem)}${extensionSuffix}`))
  }

  const indexSuffix = `(?:\\/index${extensionSuffix})?`
  const alternatives = [`(?:\\.\\.?\\/)+index${extensionSuffix}`]
  const workspaceDir = workspaceDirForFile(normalized)
  const isWorkspaceEntry = workspaceDir !== null && normalized.slice(workspaceDir.length + 1, -fileName.length) === 'src/'
  if (isWorkspaceEntry) {
    const packageName =
      (repoRoot ? readWorkspacePackageName(repoRoot, workspaceDir) : null) ??
      `@open-mercato/${workspaceDir.split('/').pop()}`
    alternatives.push(
      escapeRegExp(packageName),
      `(?:\\.\\.?\\/)+src`,
      `${SPECIFIER_BODY}\\/src\\/index${extensionSuffix}`,
    )
  } else {
    alternatives.push(`${SPECIFIER_BODY}\\/${escapeRegExp(segments[segments.length - 2])}${indexSuffix}`)
  }
  return new RegExp(quoted(`(?:${alternatives.join('|')})`))
}

const SCANNED_SOURCE_FILE_PATTERN = /\.(?:[cm]?[jt]sx?)$/
const MODULE_SPECIFIER_PATTERN = /['"`]([^'"`\n]+)['"`]/g

function deletedFileNamePattern(deletedFile: string): RegExp | null {
  const fileName = normalizePath(deletedFile).split('/').pop() ?? ''
  if (!fileName) return null
  return new RegExp(`['"\`/]${escapeRegExp(fileName)}['"\`]`)
}

type DeletedFileTargets = {
  absolutePaths: Set<string>
  packageSpecifiers: Set<string>
  fileNamePatterns: RegExp[]
}

function stripSourceExtension(value: string): string {
  return value.replace(/\.[cm]?[jt]sx?$/, '')
}

function buildDeletedFileTargets(repoRoot: string, workspaceDir: string, deletedFiles: readonly string[]): DeletedFileTargets {
  const targets: DeletedFileTargets = { absolutePaths: new Set(), packageSpecifiers: new Set(), fileNamePatterns: [] }
  for (const file of deletedFiles) {
    const normalized = normalizePath(file)
    const absolute = path.join(repoRoot, normalized)
    const withoutExtension = stripSourceExtension(absolute)
    targets.absolutePaths.add(absolute)
    targets.absolutePaths.add(withoutExtension)
    const isIndex = path.basename(withoutExtension) === 'index'
    if (isIndex) targets.absolutePaths.add(path.dirname(absolute))

    const ownerDir = workspaceDirForFile(normalized)
    if (ownerDir === workspaceDir) {
      const namePattern = deletedFileNamePattern(normalized)
      if (namePattern) targets.fileNamePatterns.push(namePattern)
    }
    if (!ownerDir) continue
    const srcPrefix = `${ownerDir}/src/`
    if (!normalized.startsWith(srcPrefix)) continue
    const packageName = readWorkspacePackageName(repoRoot, ownerDir) ?? `@open-mercato/${ownerDir.split('/').pop()}`
    const underSrc = normalized.slice(srcPrefix.length)
    targets.packageSpecifiers.add(`${packageName}/${underSrc}`)
    targets.packageSpecifiers.add(`${packageName}/${stripSourceExtension(underSrc)}`)
    if (isIndex) {
      const directory = path.posix.dirname(underSrc)
      targets.packageSpecifiers.add(directory === '.' ? packageName : `${packageName}/${directory}`)
    }
  }
  return targets
}

function sourceReferencesDeletedFile(fullPath: string, source: string, targets: DeletedFileTargets): boolean {
  if (targets.fileNamePatterns.some((pattern) => pattern.test(source))) return true
  for (const match of source.matchAll(MODULE_SPECIFIER_PATTERN)) {
    const specifier = match[1]
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const resolved = path.resolve(path.dirname(fullPath), specifier)
      if (targets.absolutePaths.has(resolved) || targets.absolutePaths.has(stripSourceExtension(resolved))) return true
    } else if (targets.packageSpecifiers.has(specifier)) {
      return true
    }
  }
  return false
}

export type DeletedFileReferences = {
  testPaths: string[]
  sourcePaths: string[]
}

/**
 * Jest's `--findRelatedTests` cannot follow an import of a file that no longer exists, so a
 * deleted file is matched to the files that still name it. Tests are matched by module
 * specifier and, inside the deleted file's own workspace, by its file name as a path segment
 * (fixtures built with `path.join(__dirname, 'fixtures', 'x.mjs')`); they run directly.
 * Non-test files (shared test helpers, other sources) are matched by resolving their relative
 * and package specifiers exactly, and become related-test inputs so the tests that reach the
 * deletion through them run too.
 */
export function findFilesReferencingDeletedFiles(
  repoRoot: string,
  workspaceDir: string,
  deletedFiles: readonly string[],
): DeletedFileReferences {
  const normalizedWorkspaceDir = normalizePath(workspaceDir).replace(/\/+$/, '')
  const candidates = deletedFiles.filter((file) => !TEST_FILE_PATTERN.test(file))
  if (candidates.length === 0) return { testPaths: [], sourcePaths: [] }
  const testPatterns = candidates
    .map((file) => deletedFileSpecifierPattern(file, repoRoot))
    .filter((pattern): pattern is RegExp => pattern !== null)
  const targets = buildDeletedFileTargets(repoRoot, normalizedWorkspaceDir, candidates)
  testPatterns.push(...targets.fileNamePatterns)

  const workspaceRoot = path.join(repoRoot, normalizedWorkspaceDir)
  const scannedFiles: string[] = []
  collectFilesUnderDir(path.join(workspaceRoot, 'src'), scannedFiles, SCANNED_SOURCE_FILE_PATTERN)

  const testPaths: string[] = []
  const sourcePaths: string[] = []
  for (const fullPath of scannedFiles) {
    let source: string
    try {
      source = fs.readFileSync(fullPath, 'utf8')
    } catch {
      continue
    }
    if (TEST_FILE_PATTERN.test(path.basename(fullPath))) {
      if (testPatterns.some((pattern) => pattern.test(source))) {
        testPaths.push(path.relative(workspaceRoot, fullPath).split(path.sep).join('/'))
      }
    } else if (sourceReferencesDeletedFile(fullPath, source, targets)) {
      sourcePaths.push(fullPath)
    }
  }
  return { testPaths: testPaths.sort(compareStrings), sourcePaths: sourcePaths.sort(compareStrings) }
}

export function findTestsReferencingDeletedFiles(
  repoRoot: string,
  workspaceDir: string,
  deletedFiles: readonly string[],
): string[] {
  return findFilesReferencingDeletedFiles(repoRoot, workspaceDir, deletedFiles).testPaths
}

function normalizeAreaModules(areaModules: readonly string[] | undefined): string[] {
  if (!areaModules) return []
  const unique = new Set<string>()
  for (const raw of areaModules) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
      continue
    }
    unique.add(trimmed)
  }
  return [...unique].sort(compareStrings)
}

export function planRelatedUnitTests(input: PlanRelatedUnitTestsInput): UnitTestPlan {
  const plan = planAllRelatedUnitTests(input)
  if (!input.onlyWorkspace) return plan
  const workspaceDir = normalizePath(input.onlyWorkspace).replace(/\/+$/, '')
  if (plan.fullSuite) {
    const workspace = discoverWorkspaces(input.repoRoot).get(workspaceDir)
    if (!workspace || !workspace.hasJestConfig) return { fullSuite: false, jestRuns: [], nonJestWorkspaces: [] }
    return {
      fullSuite: false,
      jestRuns: [
        {
          workspaceDir,
          packageName: workspace.packageName,
          mode: 'full',
          files: [],
          areaModulePaths: [],
          guardTestPaths: [],
          extraRoots: [],
          forceExit: workspaceDir === 'packages/ai-assistant',
        },
      ],
      nonJestWorkspaces: [],
    }
  }
  return {
    fullSuite: false,
    jestRuns: plan.jestRuns.filter((run) => run.workspaceDir === workspaceDir),
    nonJestWorkspaces: [],
  }
}

function planAllRelatedUnitTests({
  repoRoot,
  changedFiles,
  areaModules,
}: PlanRelatedUnitTestsInput): UnitTestPlan {
  const activeFiles: string[] = []
  const seenFiles = new Set<string>()
  for (const rawFile of changedFiles) {
    const normalized = normalizePath(rawFile)
    if (!normalized || seenFiles.has(normalized)) continue
    seenFiles.add(normalized)
    if (isIgnoredForUnitTests(normalized)) continue
    activeFiles.push(normalized)
  }

  if (activeFiles.some((file) => isRootUnitTestInfraPath(file))) {
    return {
      fullSuite: true,
      jestRuns: [],
      nonJestWorkspaces: [],
    }
  }

  const workspaces = discoverWorkspaces(repoRoot)
  const consumersByWorkspace = buildWorkspaceConsumerGraph(workspaces)
  const repoWideGuardPaths = loadRepoWideGuardPaths(repoRoot)
  const normalizedAreaModules = normalizeAreaModules(areaModules)

  const groupedByWorkspace = new Map<string, string[]>()
  const changedWorkspaces = new Set<string>()
  const deletedFiles: string[] = []
  const workspacesWithDeletedFiles = new Set<string>()
  const allExistingChangedFilesSet = new Set<string>()

  for (const file of activeFiles) {
    const absFile = path.resolve(repoRoot, file)
    const exists = fs.existsSync(absFile)
    if (exists) {
      allExistingChangedFilesSet.add(absFile)
    }

    const workspaceDir = workspaceDirForFile(file)
    if (!workspaceDir) continue
    const prefix = `${workspaceDir}/`
    if (!file.startsWith(prefix)) continue
    const relativePath = file.slice(prefix.length)
    if (!relativePath) continue

    const list = groupedByWorkspace.get(workspaceDir)
    if (list) {
      list.push(relativePath)
    } else {
      groupedByWorkspace.set(workspaceDir, [relativePath])
    }

    changedWorkspaces.add(workspaceDir)
    if (!exists) {
      workspacesWithDeletedFiles.add(workspaceDir)
      deletedFiles.push(file)
    }
  }

  const allExistingChangedFiles = [...allExistingChangedFilesSet].sort(compareStrings)
  const affectedWorkspaces = collectTransitiveConsumers(
    changedWorkspaces,
    consumersByWorkspace,
  )
  const workspacesReachedByDeletions = collectTransitiveConsumers(
    workspacesWithDeletedFiles,
    consumersByWorkspace,
  )

  const sortedWorkspaceDirs = [...workspaces.keys()].sort(compareStrings)
  const jestRuns: JestWorkspaceRun[] = []

  for (const workspaceDir of sortedWorkspaceDirs) {
    const workspace = workspaces.get(workspaceDir)
    if (!workspace || !workspace.hasJestConfig) continue

    const wsChangedFiles = groupedByWorkspace.get(workspaceDir) ?? []
    const triggersFull = wsChangedFiles.some((rel) => isWorkspaceFullTestTrigger(rel))

    const affectedDependencies = affectedWorkspaces.has(workspaceDir)
      ? [...collectTransitiveDependencies(workspaceDir, consumersByWorkspace)]
          .filter((dependencyDir) => affectedWorkspaces.has(dependencyDir))
          .sort(compareStrings)
      : []
    const needsWidenedRoots = affectedDependencies.length > 0
    const canWidenRoots = isTestMatchAnchoredToRootDir(workspace.jestConfigContent)
    const mode: 'full' | 'related' =
      triggersFull || (needsWidenedRoots && !canWidenRoots)
        ? 'full'
        : 'related'

    const deletionReferences =
      mode !== 'full' && workspacesReachedByDeletions.has(workspaceDir)
        ? findFilesReferencingDeletedFiles(repoRoot, workspaceDir, deletedFiles)
        : { testPaths: [], sourcePaths: [] }

    const files =
      mode === 'full'
        ? []
        : [
            ...new Set([
              ...(affectedWorkspaces.has(workspaceDir) ? allExistingChangedFiles : []),
              ...deletionReferences.sourcePaths,
            ]),
          ].sort(compareStrings)

    const extraRoots =
      mode === 'full' || files.length === 0
        ? []
        : affectedDependencies.map((dependencyDir) => sourceRootFor(repoRoot, dependencyDir))

    const guardTestSet = new Set(
      mode === 'full'
        ? []
        : findDiskScanningGuardTests(repoRoot, workspaceDir, wsChangedFiles, repoWideGuardPaths),
    )
    for (const testPath of deletionReferences.testPaths) guardTestSet.add(testPath)
    if (mode !== 'full' && wsChangedFiles.includes('package.json')) {
      for (const testPath of findManifestProbeTests(repoRoot, workspaceDir)) guardTestSet.add(testPath)
    }
    if (mode !== 'full') {
      for (const trigger of CROSS_WORKSPACE_PACKED_TESTS) {
        if (trigger.workspaceDir !== workspaceDir) continue
        if (!trigger.triggerWorkspaces.some((ws) => changedWorkspaces.has(ws))) continue
        const fullTestPath = path.join(repoRoot, workspaceDir, trigger.testPath)
        if (files.includes(fullTestPath)) {
          guardTestSet.delete(trigger.testPath)
          continue
        }
        if (fs.existsSync(fullTestPath)) {
          guardTestSet.add(trigger.testPath)
        }
      }
    }
    const guardTestPaths = [...guardTestSet].sort(compareStrings)

    const areaModulePaths: string[] = []
    for (const moduleId of normalizedAreaModules) {
      const moduleDir = path.join(repoRoot, workspaceDir, 'src', 'modules', moduleId)
      if (fs.existsSync(moduleDir) && fs.statSync(moduleDir).isDirectory()) {
        areaModulePaths.push(`src/modules/${moduleId}/`)
      }
    }

    const forceExit = workspaceDir === 'packages/ai-assistant'

    if (
      mode === 'full' ||
      files.length > 0 ||
      areaModulePaths.length > 0 ||
      guardTestPaths.length > 0
    ) {
      jestRuns.push({
        workspaceDir,
        packageName: workspace.packageName,
        mode,
        files,
        areaModulePaths,
        guardTestPaths,
        extraRoots,
        forceExit,
      })
    }
  }

  const nonJestWorkspaces: NonJestWorkspaceRun[] = []
  const eslintPluginDsWorkspace = workspaces.get('packages/eslint-plugin-ds')
  if (
    eslintPluginDsWorkspace &&
    activeFiles.some((file) => file.startsWith('packages/eslint-plugin-ds/'))
  ) {
    nonJestWorkspaces.push({
      workspaceDir: eslintPluginDsWorkspace.workspaceDir,
      packageName: eslintPluginDsWorkspace.packageName,
    })
  }

  return {
    fullSuite: false,
    jestRuns,
    nonJestWorkspaces,
  }
}

type CliOptions = {
  changedFilesFile: string | null
  areaModules: string[]
  onlyWorkspace: string | undefined
  dryRun: boolean
  repoRoot: string
}

function parseCliArgs(argv: readonly string[], defaultRepoRoot: string): CliOptions {
  let changedFilesFile: string | null = null
  let areaModules: string[] = []
  let onlyWorkspace: string | undefined
  let dryRun = false
  let repoRoot = defaultRepoRoot

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--changed-files-file') {
      const value = argv[i + 1]
      if (!value) throw new Error('--changed-files-file requires a path argument')
      changedFilesFile = value
      i += 1
    } else if (arg.startsWith('--changed-files-file=')) {
      changedFilesFile = arg.slice('--changed-files-file='.length)
    } else if (arg === '--area-modules') {
      const value = argv[i + 1]
      if (value === undefined) throw new Error('--area-modules requires a csv argument')
      areaModules = value.split(',').map((item) => item.trim()).filter(Boolean)
      i += 1
    } else if (arg.startsWith('--area-modules=')) {
      areaModules = arg
        .slice('--area-modules='.length)
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    } else if (arg === '--workspace') {
      const value = argv[i + 1]
      if (!value) throw new Error('--workspace requires a workspace directory argument')
      onlyWorkspace = value
      i += 1
    } else if (arg.startsWith('--workspace=')) {
      onlyWorkspace = arg.slice('--workspace='.length)
    } else if (arg === '--repo-root') {
      const value = argv[i + 1]
      if (!value) throw new Error('--repo-root requires a path argument')
      repoRoot = path.resolve(value)
      i += 1
    } else if (arg.startsWith('--repo-root=')) {
      repoRoot = path.resolve(arg.slice('--repo-root='.length))
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return { changedFilesFile, areaModules, onlyWorkspace, dryRun, repoRoot }
}

function loadChangedFiles(repoRoot: string, changedFilesFile: string | null): string[] {
  if (changedFilesFile) {
    const content = fs.readFileSync(changedFilesFile, 'utf8')
    return content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  }

  const diff = spawnSync('git', ['diff', '--name-only', 'HEAD^1', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  if (diff.error) {
    throw diff.error
  }
  if (diff.status !== 0) {
    const stderr = (diff.stderr ?? '').trim()
    throw new Error(
      `git diff --name-only HEAD^1 HEAD failed (exit ${diff.status ?? 1})${stderr ? `: ${stderr}` : ''}`,
    )
  }
  return (diff.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function runStep(command: string, args: string[], cwd: string): void {
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (result.error) {
    console.error(`[related-unit-tests] Failed to spawn ${command}: ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

function runCli(): void {
  const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const options = parseCliArgs(process.argv.slice(2), defaultRepoRoot)
  const changedFiles = loadChangedFiles(options.repoRoot, options.changedFilesFile)
  const plan = planRelatedUnitTests({
    repoRoot: options.repoRoot,
    changedFiles,
    areaModules: options.areaModules,
    onlyWorkspace: options.onlyWorkspace,
  })

  if (options.dryRun) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
    return
  }

  if (plan.fullSuite) {
    console.log('[related-unit-tests] Root test infrastructure changed; running full yarn test suite.')
    runStep('yarn', ['test'], options.repoRoot)
    return
  }

  const totalPlanned = plan.jestRuns.length + plan.nonJestWorkspaces.length

  if (totalPlanned === 0) {
    console.log('[related-unit-tests] No unit test runs planned; skipping.')
    return
  }

  console.log(
    `[related-unit-tests] Plan: ${plan.jestRuns.length} Jest workspace(s), ${plan.nonJestWorkspaces.length} non-Jest workspace(s).`,
  )

  const jestBin = path.join(options.repoRoot, 'node_modules', '.bin', 'jest')

  for (const run of plan.jestRuns) {
    const cwd = path.join(options.repoRoot, run.workspaceDir)
    const forceExitArgs = run.forceExit ? ['--forceExit'] : []

    if (run.mode === 'full') {
      console.log(`[related-unit-tests] Running full Jest suite in ${run.workspaceDir}`)
      runStep(jestBin, ['--config', 'jest.config.cjs', ...forceExitArgs], cwd)
      continue
    }

    if (run.files.length > 0) {
      console.log(
        `[related-unit-tests] Running related Jest tests in ${run.workspaceDir} (${run.files.length} file(s))`,
      )
      runStep(
        jestBin,
        [
          '--config',
          'jest.config.cjs',
          ...(run.extraRoots.length > 0
            ? [
                `--roots=${cwd}`,
                ...run.extraRoots.map((root) => `--roots=${path.join(options.repoRoot, root)}`),
              ]
            : []),
          '--findRelatedTests',
          '--passWithNoTests',
          ...forceExitArgs,
          ...run.files,
        ],
        cwd,
      )
    }

    if (run.guardTestPaths.length > 0) {
      console.log(
        `[related-unit-tests] Running disk-scanning guard tests in ${run.workspaceDir} (${run.guardTestPaths.length} file(s))`,
      )
      runStep(
        jestBin,
        [
          '--config',
          'jest.config.cjs',
          '--runTestsByPath',
          '--passWithNoTests',
          ...forceExitArgs,
          ...run.guardTestPaths,
        ],
        cwd,
      )
    }

    if (run.areaModulePaths.length > 0) {
      console.log(
        `[related-unit-tests] Running area module Jest tests in ${run.workspaceDir} (${run.areaModulePaths.join(', ')})`,
      )
      runStep(
        jestBin,
        [
          '--config',
          'jest.config.cjs',
          '--passWithNoTests',
          ...forceExitArgs,
          ...run.areaModulePaths,
        ],
        cwd,
      )
    }
  }

  for (const workspace of plan.nonJestWorkspaces) {
    console.log(`[related-unit-tests] Running yarn workspace ${workspace.packageName} test`)
    runStep('yarn', ['workspace', workspace.packageName, 'test'], options.repoRoot)
  }

  console.log('[related-unit-tests] Completed all planned unit test runs.')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli()
}
