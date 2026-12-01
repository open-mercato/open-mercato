import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CREATE_APP_TEMPLATE_PREFIX = 'packages/create-app/template/'
const INTEGRATION_DIR_PATTERN = /(?:^|\/)__integration__\//
const WORKSPACE_DIR_PATTERN = /^(packages|apps)\/([^/]+)(?:\/|$)/

const FULL_TEST_TRIGGER_PATTERNS: readonly RegExp[] = [
  /^package\.json$/,
  /^jest\.config\.[^/]+$/,
  /^jest\..*setup[^/]*$/,
  /^tsconfig[^/]*\.json$/,
]

export type JestWorkspaceRun = {
  workspaceDir: string
  packageName: string
  mode: 'full' | 'related'
  files: string[]
  areaModulePaths: string[]
  forceExit: boolean
}

export type NonJestWorkspaceRun = {
  workspaceDir: string
  packageName: string
}

export type UnitTestPlan = {
  jestRuns: JestWorkspaceRun[]
  nonJestWorkspaces: NonJestWorkspaceRun[]
  runRootScriptsTests: boolean
}

export type PlanRelatedUnitTestsInput = {
  repoRoot: string
  changedFiles: readonly string[]
  areaModules?: readonly string[]
}

type DiscoveredWorkspace = {
  workspaceDir: string
  packageName: string
  hasJestConfig: boolean
}

function normalizePath(file: string): string {
  return file.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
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
      try {
        const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as { name?: unknown }
        if (typeof parsed.name === 'string' && parsed.name.trim().length > 0) {
          packageName = parsed.name.trim()
        }
      } catch {
        // Fall back to workspaceDir if package.json cannot be parsed.
      }

      const hasJestConfig = fs.existsSync(path.join(repoRoot, workspaceDir, 'jest.config.cjs'))
      workspaces.set(workspaceDir, {
        workspaceDir,
        packageName,
        hasJestConfig,
      })
    }
  }

  return workspaces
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
  return [...unique].sort()
}

export function planRelatedUnitTests({
  repoRoot,
  changedFiles,
  areaModules,
}: PlanRelatedUnitTestsInput): UnitTestPlan {
  const workspaces = discoverWorkspaces(repoRoot)
  const normalizedAreaModules = normalizeAreaModules(areaModules)

  const activeFiles: string[] = []
  const seenFiles = new Set<string>()
  for (const rawFile of changedFiles) {
    const normalized = normalizePath(rawFile)
    if (!normalized || seenFiles.has(normalized)) continue
    seenFiles.add(normalized)
    if (isIgnoredForUnitTests(normalized)) continue
    activeFiles.push(normalized)
  }

  const groupedByWorkspace = new Map<string, string[]>()
  for (const file of activeFiles) {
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
  }

  const sortedWorkspaceDirs = [...workspaces.keys()].sort()
  const jestRuns: JestWorkspaceRun[] = []

  for (const workspaceDir of sortedWorkspaceDirs) {
    const workspace = workspaces.get(workspaceDir)
    if (!workspace || !workspace.hasJestConfig) continue

    const wsChangedFiles = groupedByWorkspace.get(workspaceDir) ?? []
    const triggersFull = wsChangedFiles.some((rel) => isWorkspaceFullTestTrigger(rel))
    const mode: 'full' | 'related' = triggersFull ? 'full' : 'related'

    const existingFiles =
      mode === 'full'
        ? []
        : wsChangedFiles
            .filter((rel) => fs.existsSync(path.join(repoRoot, workspaceDir, rel)))
            .sort()

    const areaModulePaths: string[] = []
    for (const moduleId of normalizedAreaModules) {
      const moduleDir = path.join(repoRoot, workspaceDir, 'src', 'modules', moduleId)
      if (fs.existsSync(moduleDir) && fs.statSync(moduleDir).isDirectory()) {
        areaModulePaths.push(`src/modules/${moduleId}/`)
      }
    }

    const forceExit = workspaceDir === 'packages/ai-assistant'

    if (mode === 'full' || existingFiles.length > 0 || areaModulePaths.length > 0) {
      jestRuns.push({
        workspaceDir,
        packageName: workspace.packageName,
        mode,
        files: existingFiles,
        areaModulePaths,
        forceExit,
      })
    }
  }

  const nonJestWorkspaces: NonJestWorkspaceRun[] = []
  const createAppWorkspace = workspaces.get('packages/create-app')
  if (
    createAppWorkspace &&
    activeFiles.some(
      (file) => file.startsWith('packages/create-app/') || file.startsWith('apps/mercato/'),
    )
  ) {
    nonJestWorkspaces.push({
      workspaceDir: createAppWorkspace.workspaceDir,
      packageName: createAppWorkspace.packageName,
    })
  }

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

  const runRootScriptsTests = activeFiles.some(
    (file) => file.startsWith('scripts/') || file.startsWith('.github/'),
  )

  return {
    jestRuns,
    nonJestWorkspaces,
    runRootScriptsTests,
  }
}

type CliOptions = {
  changedFilesFile: string | null
  areaModules: string[]
  dryRun: boolean
  repoRoot: string
}

function parseCliArgs(argv: readonly string[], defaultRepoRoot: string): CliOptions {
  let changedFilesFile: string | null = null
  let areaModules: string[] = []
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

  return { changedFilesFile, areaModules, dryRun, repoRoot }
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
  })

  if (options.dryRun) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
    return
  }

  const totalPlanned =
    plan.jestRuns.length +
    plan.nonJestWorkspaces.length +
    (plan.runRootScriptsTests ? 1 : 0)

  if (totalPlanned === 0) {
    console.log('[related-unit-tests] No unit test runs planned; skipping.')
    return
  }

  console.log(
    `[related-unit-tests] Plan: ${plan.jestRuns.length} Jest workspace(s), ${plan.nonJestWorkspaces.length} non-Jest workspace(s), root scripts=${plan.runRootScriptsTests ? 'yes' : 'no'}.`,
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
          '--findRelatedTests',
          '--passWithNoTests',
          ...forceExitArgs,
          ...run.files,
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

  if (plan.runRootScriptsTests) {
    console.log('[related-unit-tests] Running yarn test:scripts')
    runStep('yarn', ['test:scripts'], options.repoRoot)
  }

  console.log('[related-unit-tests] Completed all planned unit test runs.')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli()
}
