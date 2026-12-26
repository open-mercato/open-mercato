import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildSync } from 'esbuild'
import { requirePackageBuild } from './package-build-artifacts.js'
import { collectPrivateEnterpriseModuleIds } from '../setup/tools/shared.js'

const pkgRoot = fileURLToPath(new URL('../../', import.meta.url))
const repoRoot = path.resolve(pkgRoot, '..', '..')
const distBin = path.join(pkgRoot, 'dist', 'index.js')
const distGuidesDir = path.join(pkgRoot, 'dist', 'agentic', 'guides')

requirePackageBuild(pkgRoot)

const DATA_EXIT_ERASURE_API_PROBES: ReadonlyArray<{ method: string; path: string }> = [
  { method: 'POST', path: '/data_exit/subjects/resolve' },
  { method: 'POST', path: '/data_exit/subjects/erasure/preview' },
  { method: 'POST', path: '/data_exit/subjects/erasure' },
  { method: 'POST', path: '/data_exit/subjects/erasure/batch/preview' },
  { method: 'POST', path: '/data_exit/subjects/erasure/batch' },
  { method: 'POST', path: '/data_exit/runs/11111111-1111-4111-8111-111111111111/approval-preview' },
  { method: 'POST', path: '/data_exit/runs/11111111-1111-4111-8111-111111111111/approve' },
  { method: 'POST', path: '/data_exit/runs/11111111-1111-4111-8111-111111111111/reject' },
  { method: 'POST', path: '/data_exit/runs/11111111-1111-4111-8111-111111111111/retry' },
  { method: 'GET', path: '/data_exit/runs/11111111-1111-4111-8111-111111111111/certificate' },
  { method: 'GET', path: '/data_exit/runs' },
]

const DATA_EXIT_UI_PROBES = [
  '/backend/config/data-exit',
  '/backend/config/data-exit/new',
  '/backend/config/data-exit/subject',
  '/backend/config/data-exit/11111111-1111-4111-8111-111111111111',
] as const

const ENTERPRISE_PRIVACY_UI_PROBES = [
  '/backend/config/privacy/requests',
  '/backend/config/privacy/requests/11111111-1111-4111-8111-111111111111',
  '/backend/privacy',
] as const

const DATA_EXIT_WORKER_QUEUES = [
  'data-exit-run',
  'data-exit-dispatch-due',
  'data-exit-expire',
] as const

const DATA_EXIT_ACL_FEATURES = [
  'data_exit.view',
  'data_exit.subject_export',
  'data_exit.subject_anonymize',
  'data_exit.subject_delete',
  'data_exit.subject_erasure_approve',
] as const

const DATA_EXIT_DI_KEYS = [
  'dataExitSubjectService',
  'dataExitSubjectErasureDelegate',
  'dataExitPrivacyHandler',
] as const

const DATA_EXIT_SCHEDULE_IDS = [
  '0d5e7c1a-6a43-5f0e-9f1b-3d2a8c7e1001',
  '0d5e7c1a-6a43-5f0e-9f1b-3d2a8c7e1002',
] as const

const PRIVATE_REGISTRY_ENV_KEYS = [
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'YARN_NPM_AUTH_TOKEN',
  'YARN_NPM_IDENT_AUTH',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'OM_REGISTRY_TOKEN',
] as const

const ENTERPRISE_ENV_KEYS = [
  'OM_ENABLE_ENTERPRISE_MODULES',
  'OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT',
  'OM_ENABLE_ENTERPRISE_MODULES_PRIVACY',
  'OM_ENABLE_ENTERPRISE_MODULES_SSO',
  'OM_ENABLE_ENTERPRISE_MODULES_SECURITY',
  'OM_ENABLE_ENTERPRISE_MODULES_AGENTS',
  'OM_ENABLE_ENTERPRISE_MODULES_BACKUPS',
  'OM_ENABLE_ENTERPRISE_MODULES_APM',
  'OM_ENABLE_ENTERPRISE_MODULES_ENCRYPTION_KEYS',
  'OM_TENANT_RLS',
] as const

/**
 * Minimal GDPR fixture `src/modules.ts` keeping every OSS root + post_erase
 * privacy module (`auth`, `customers`, `customer_accounts`, `entities`,
 * `attachments`, `audit_logs`, `query_index`, `search`) plus `scheduler` and
 * `progress`, paired with the shipped template's Enterprise toggle logic.
 */
const PUBLIC_ONLY_FIXTURE_MODULES_TS = `import type { ModuleOverrides } from '@open-mercato/shared/modules/overrides'

export type ModuleEntry = {
  id: string
  from?: '@open-mercato/core' | '@app' | string
  locator?: string
  packageName?: string
  overrides?: ModuleOverrides
}

export const enabledModules: ModuleEntry[] = [
  { id: 'auth', from: '@open-mercato/core' },
  { id: 'directory', from: '@open-mercato/core' },
  { id: 'configs', from: '@open-mercato/core' },
  { id: 'dictionaries', from: '@open-mercato/core' },
  { id: 'feature_toggles', from: '@open-mercato/core' },
  { id: 'progress', from: '@open-mercato/core' },
  { id: 'customers', from: '@open-mercato/core' },
  { id: 'customer_accounts', from: '@open-mercato/core' },
  { id: 'entities', from: '@open-mercato/core' },
  { id: 'query_index', from: '@open-mercato/core' },
  { id: 'audit_logs', from: '@open-mercato/core' },
  { id: 'attachments', from: '@open-mercato/core' },
  { id: 'search', from: '@open-mercato/search' },
  { id: 'events', from: '@open-mercato/events' },
  { id: 'scheduler', from: '@open-mercato/scheduler' },
  { id: 'notifications', from: '@open-mercato/core' },
  { id: 'dashboards', from: '@open-mercato/core' },
  { id: 'api_keys', from: '@open-mercato/core' },
]
`

const ENTERPRISE_IMPORT_PATTERN =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']@open-mercato\/enterprise(?:\/[^"']*)?["']/

const GDPR_FIXTURE_MODULES_TS = `import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import type { ModuleOverrides } from '@open-mercato/shared/modules/overrides'

export type ModuleEntry = {
  id: string
  from?: '@open-mercato/core' | '@app' | string
  locator?: string
  packageName?: string
  overrides?: ModuleOverrides
}

export const enabledModules: ModuleEntry[] = [
  { id: 'auth', from: '@open-mercato/core' },
  { id: 'directory', from: '@open-mercato/core' },
  { id: 'configs', from: '@open-mercato/core' },
  { id: 'dictionaries', from: '@open-mercato/core' },
  { id: 'feature_toggles', from: '@open-mercato/core' },
  { id: 'progress', from: '@open-mercato/core' },
  { id: 'customers', from: '@open-mercato/core' },
  { id: 'customer_accounts', from: '@open-mercato/core' },
  { id: 'entities', from: '@open-mercato/core' },
  { id: 'query_index', from: '@open-mercato/core' },
  { id: 'audit_logs', from: '@open-mercato/core' },
  { id: 'attachments', from: '@open-mercato/core' },
  { id: 'search', from: '@open-mercato/search' },
  { id: 'events', from: '@open-mercato/events' },
  { id: 'scheduler', from: '@open-mercato/scheduler' },
  { id: 'notifications', from: '@open-mercato/core' },
  { id: 'dashboards', from: '@open-mercato/core' },
  { id: 'api_keys', from: '@open-mercato/core' },
]

const enterpriseModulesEnabled = parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false)

if (enterpriseModulesEnabled) {
  enabledModules.push(
    { id: 'tenant_boundaries', from: '@open-mercato/enterprise' },
    { id: 'record_locks', from: '@open-mercato/enterprise' },
  )
}

if (enterpriseModulesEnabled && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT, true)) {
  enabledModules.push({ id: 'data_exit', from: '@open-mercato/enterprise' })
}

if (enterpriseModulesEnabled && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_PRIVACY, true)) {
  enabledModules.push({ id: 'privacy', from: '@open-mercato/enterprise' })
}
`

function buildVariantEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OM_SKIP_EXTERNAL_SKILLS: '1',
    OM_CLI_QUIET: '1',
  }
  for (const key of [...PRIVATE_REGISTRY_ENV_KEYS, ...ENTERPRISE_ENV_KEYS]) {
    delete env[key]
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

function scaffoldApp(
  targetDir: string,
  envOverrides: Record<string, string | undefined> = {},
  extraArgs: string[] = ['--preset', 'classic', '--agents', 'codex', '--no-init-git'],
): void {
  const env = buildVariantEnv(envOverrides)
  try {
    execFileSync(process.execPath, [distBin, targetDir, ...extraArgs], {
      cwd: pkgRoot,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    })
  } catch (error) {
    const failed = error as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string }
    throw new Error([
      `create-mercato-app failed for ${targetDir}`,
      failed.stdout?.toString().trim(),
      failed.stderr?.toString().trim(),
      failed.message,
    ].filter(Boolean).join('\n'))
  }
}

function stageWorkspacePackages(appDir: string, options: { includeEnterprise: boolean }): void {
  const appNodeModules = path.join(appDir, 'node_modules')
  const scopeDir = path.join(appNodeModules, '@open-mercato')
  fs.mkdirSync(scopeDir, { recursive: true })

  const workspaceNodeModules = path.join(repoRoot, 'node_modules')
  for (const entry of fs.readdirSync(workspaceNodeModules)) {
    if (entry.startsWith('.') || entry === '@open-mercato') continue
    fs.symlinkSync(
      path.join(workspaceNodeModules, entry),
      path.join(appNodeModules, entry),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
  }

  const packagesDir = path.join(repoRoot, 'packages')
  let staged = 0
  for (const dirent of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue
    if (!options.includeEnterprise && (dirent.name === 'enterprise' || dirent.name.startsWith('enterprise-'))) {
      continue
    }
    const packageDir = path.join(packagesDir, dirent.name)
    const manifestPath = path.join(packageDir, 'package.json')
    const distDir = path.join(packageDir, 'dist')
    if (!fs.existsSync(manifestPath) || !fs.existsSync(distDir)) continue

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      name?: string
      version?: string
      main?: string
      type?: string
      bin?: unknown
      exports?: unknown
      imports?: unknown
      openMercato?: unknown
    }
    if (!manifest.name?.startsWith('@open-mercato/')) continue

    const installedDir = path.join(scopeDir, manifest.name.slice('@open-mercato/'.length))
    fs.mkdirSync(installedDir, { recursive: true })
    fs.writeFileSync(
      path.join(installedDir, 'package.json'),
      `${JSON.stringify({
        name: manifest.name,
        version: manifest.version,
        main: manifest.main,
        type: manifest.type,
        bin: manifest.bin,
        exports: manifest.exports,
        imports: manifest.imports,
        openMercato: manifest.openMercato,
      }, null, 2)}\n`,
    )
    fs.symlinkSync(distDir, path.join(installedDir, 'dist'), 'dir')
    for (const subDirName of ['src', 'bin'] as const) {
      const subDir = path.join(packageDir, subDirName)
      if (fs.existsSync(subDir)) {
        fs.symlinkSync(subDir, path.join(installedDir, subDirName), 'dir')
      }
    }
    staged += 1
  }

  assert.ok(staged > 0, 'No built @open-mercato packages found; run `yarn build:packages` first')
}

function runMercatoCli(
  appDir: string,
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    ['scripts/mercato-cli.mjs', ...args],
    {
      cwd: appDir,
      env: buildVariantEnv(envOverrides),
      encoding: 'utf8',
      timeout: 90_000,
    },
  )
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

function listFilesRecursive(dir: string, root: string = dir): string[] {
  if (!fs.existsSync(dir)) return []
  const files: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(absolute, root))
    } else if (entry.isFile()) {
      files.push(path.relative(root, absolute).replace(/\\/g, '/'))
    }
  }
  return files.sort((left, right) => left.localeCompare(right))
}

function compileRuntimeEntrypointsSmoke(
  appDir: string,
  options: { expectEnterpriseInBundle: boolean; forbidEnterpriseStrings?: boolean },
): void {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-gdpr-esbuild-smoke-'))
  try {
    const entryPoints = [
      'src/modules.ts',
      'src/bootstrap.ts',
      'src/bootstrap-api.ts',
      'src/di.ts',
      '.mercato/generated/modules.cli.generated.ts',
      '.mercato/generated/api-route-shards.generated.ts',
      '.mercato/generated/backend-route-shards.generated.ts',
      '.mercato/generated/di.generated.ts',
    ].map((rel) => path.join(appDir, rel))

    const result = buildSync({
      entryPoints,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      outdir: outDir,
      packages: 'external',
      tsconfig: path.join(appDir, 'tsconfig.json'),
      logLevel: 'silent',
    })
    assert.equal(result.errors.length, 0, `esbuild smoke had errors: ${JSON.stringify(result.errors)}`)

    const bundledFiles = listFilesRecursive(outDir).filter((file) => file.endsWith('.js'))
    assert.ok(bundledFiles.length >= entryPoints.length, 'esbuild smoke must emit all compiled entry points')

    const enterpriseImportFiles: string[] = []
    const enterpriseStringFiles: string[] = []
    for (const rel of bundledFiles) {
      const code = fs.readFileSync(path.join(outDir, rel), 'utf8')
      if (ENTERPRISE_IMPORT_PATTERN.test(code)) {
        enterpriseImportFiles.push(rel)
      }
      if (code.includes('@open-mercato/enterprise')) {
        enterpriseStringFiles.push(rel)
      }
    }
    if (!options.expectEnterpriseInBundle) {
      assert.deepEqual(
        enterpriseImportFiles,
        [],
        `Compiled runtime bundles must not import @open-mercato/enterprise, found in: ${enterpriseImportFiles.join(', ')}`,
      )
      if (options.forbidEnterpriseStrings) {
        const generatedStringFiles = enterpriseStringFiles.filter((rel) => rel.includes('.mercato/generated/'))
        assert.deepEqual(
          generatedStringFiles,
          [],
          `Public-only compiled generated bundles must contain zero @open-mercato/enterprise references, found in: ${generatedStringFiles.join(', ')}`,
        )
      }
    } else {
      assert.ok(
        enterpriseImportFiles.length > 0,
        'Enterprise-enabled bundle must import @open-mercato/enterprise modules',
      )
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
}

type VariantRuntimeProbe = {
  matchedApiRoutes: Record<string, string | null>
  ossControlApiMatch: string | null
  matchedUiRoutes: Record<string, string | null>
  ossControlUiMatch: string | null
  moduleIds: string[]
  cliCommandsByModule: Record<string, string[]>
  workerIds: string[]
  workerQueues: string[]
  runtimeModuleIds: string[]
  aclFeatureIds: string[]
  privacyModuleIds: string[]
  dataExitSchedules: Array<{ id: string; sourceModule: string; targetQueue: string }>
  registeredDiKeys: string[]
}

function runVariantRuntimeProbe(
  appDir: string,
  envOverrides: Record<string, string | undefined> = {},
): VariantRuntimeProbe {
  // Emit the temporary probe inside appDir/.mercato so Node/tsx resolves all imports
  // strictly against this variant's own staged node_modules.
  const probeDir = fs.mkdtempSync(path.join(appDir, '.mercato', 'gdpr-runtime-probe-'))
  try {
    const probeSourcePath = path.join(probeDir, 'probe.ts')
    const generatedDir = path.join(appDir, '.mercato', 'generated')
    fs.writeFileSync(
      probeSourcePath,
      `import { createContainer, InjectionMode, asValue } from 'awilix'
import { findApiRouteManifestMatch, findRouteManifestMatch } from '@open-mercato/shared/modules/registry'
import { apiRoutes } from ${JSON.stringify(path.join(generatedDir, 'api-routes.generated.ts'))}
import { backendRoutes } from ${JSON.stringify(path.join(generatedDir, 'backend-routes.generated.ts'))}
import { modules as cliModules } from ${JSON.stringify(path.join(generatedDir, 'modules.cli.generated.ts'))}
import { diRegistrars } from ${JSON.stringify(path.join(generatedDir, 'di.generated.ts'))}

const apiProbes = ${JSON.stringify(DATA_EXIT_ERASURE_API_PROBES)}
const uiProbes = ${JSON.stringify([...DATA_EXIT_UI_PROBES, ...ENTERPRISE_PRIVACY_UI_PROBES])}

const matchedApiRoutes = {}
for (const probe of apiProbes) {
  const match = findApiRouteManifestMatch(apiRoutes, probe.method, probe.path)
  matchedApiRoutes[probe.method + ' ' + probe.path] = match ? match.route.moduleId : null
}
const ossControlApiMatch = findApiRouteManifestMatch(apiRoutes, 'GET', '/auth/users')?.route.moduleId ?? null

const matchedUiRoutes = {}
for (const pathname of uiProbes) {
  const match = findRouteManifestMatch(backendRoutes, pathname)
  matchedUiRoutes[pathname] = match ? match.route.moduleId : null
}
const ossControlUiMatch = findRouteManifestMatch(backendRoutes, '/backend/users')?.route.moduleId ?? null

const moduleIds = cliModules.map((mod) => mod.id)
const cliCommandsByModule = Object.fromEntries(
  cliModules
    .filter((mod) => Array.isArray(mod.cli) && mod.cli.length > 0)
    .map((mod) => [mod.id, mod.cli.map((entry) => entry.command)]),
)
const workerIds = cliModules.flatMap((mod) => (mod.workers ?? []).map((w) => w.id))
const workerQueues = cliModules.flatMap((mod) => (mod.workers ?? []).map((w) => w.queue))
const runtimeModuleIds = cliModules.filter((mod) => Boolean(mod.runtime)).map((mod) => mod.id)
const aclFeatureIds = cliModules.flatMap((mod) =>
  (mod.features ?? []).map((f) => (typeof f === 'string' ? f : f.id)),
)
const privacyModuleIds = cliModules.filter((mod) => Boolean(mod.privacy)).map((mod) => mod.id)

const dataExitSchedules = []
const spyScheduler = {
  async register(reg) {
    if (reg.sourceModule === 'data_exit' || String(reg.targetQueue ?? '').startsWith('data-exit-')) {
      dataExitSchedules.push({
        id: String(reg.id),
        sourceModule: String(reg.sourceModule),
        targetQueue: String(reg.targetQueue),
      })
    }
  },
}
const spyContainer = {
  hasRegistration: (name) => name === 'schedulerService',
  resolve: (name) => (name === 'schedulerService' ? spyScheduler : undefined),
}
const dataExitMod = cliModules.find((mod) => mod.id === 'data_exit')
if (dataExitMod?.setup?.seedDefaults) {
  await dataExitMod.setup.seedDefaults({
    em: {},
    container: spyContainer,
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
  })
}

const diContainer = createContainer({ injectionMode: InjectionMode.CLASSIC })
diContainer.register({
  em: asValue({}),
  eventBus: asValue({ emit: () => {}, emitEvent: () => {} }),
  cache: asValue(null),
})
for (const entry of diRegistrars) {
  if (!entry) continue
  if (typeof entry === 'function') {
    entry(diContainer)
  } else if (typeof entry === 'object' && typeof entry.register === 'function') {
    entry.register(diContainer)
  }
}

process.stdout.write(JSON.stringify({
  matchedApiRoutes,
  ossControlApiMatch,
  matchedUiRoutes,
  ossControlUiMatch,
  moduleIds,
  cliCommandsByModule,
  workerIds,
  workerQueues,
  runtimeModuleIds,
  aclFeatureIds,
  privacyModuleIds,
  dataExitSchedules,
  registeredDiKeys: Object.keys(diContainer.registrations),
}))
`,
    )

    const run = spawnSync(process.execPath, ['--import', 'tsx', probeSourcePath], {
      cwd: appDir,
      env: buildVariantEnv(envOverrides),
      encoding: 'utf8',
      timeout: 60_000,
    })
    assert.equal(
      run.status,
      0,
      `Runtime probe failed for ${appDir}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`,
    )
    return JSON.parse(run.stdout) as VariantRuntimeProbe
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true })
  }
}

function assertNoGeneratedEnterpriseLeak(
  appDir: string,
  options: { forbidAllEnterprise: boolean; forbidPrivacyModule: boolean },
): void {
  const generatedDir = path.join(appDir, '.mercato', 'generated')
  // Check generated source manifests (.ts/.tsx/.json/.css); skip the ephemeral
  // dynamicLoader bundle cache (*.generated.mjs), which inlines OSS auth i18n JSON.
  const files = listFilesRecursive(generatedDir).filter(
    (file) => /\.(ts|tsx|json|css)$/.test(file),
  )
  assert.ok(files.length > 0, 'Generated directory must not be empty')

  const forbiddenNeedles = [
    'modules/data_exit/',
    'data_exit.subject_anonymize',
    'data_exit.subject_delete',
    'data_exit.subject_erasure_approve',
    'data-exit-run',
    'data-exit-dispatch-due',
    'data-exit-expire',
    ...(options.forbidPrivacyModule ? ['modules/privacy/'] : []),
    ...(options.forbidAllEnterprise ? ['@open-mercato/enterprise'] : []),
  ]

  const leaks: string[] = []
  for (const rel of files) {
    const content = fs.readFileSync(path.join(generatedDir, rel), 'utf8')
    for (const needle of forbiddenNeedles) {
      if (content.includes(needle)) {
        leaks.push(`${rel} contains "${needle}"`)
      }
    }
  }
  assert.deepEqual(leaks, [], `Generated artifacts leaked forbidden Enterprise GDPR references:\n${leaks.join('\n')}`)

  const openApiPath = path.join(generatedDir, 'openapi.generated.json')
  const openApi = JSON.parse(fs.readFileSync(openApiPath, 'utf8')) as { paths?: Record<string, unknown> }
  const openApiPaths = Object.keys(openApi.paths ?? {})
  assert.ok(openApiPaths.length > 0, 'OpenAPI spec must include public OSS paths')
  assert.deepEqual(
    openApiPaths.filter((routePath) => routePath.includes('/data_exit')),
    [],
    'OpenAPI spec must exclude all /data_exit routes when Data Exit is disabled/absent',
  )
  if (options.forbidPrivacyModule) {
    assert.deepEqual(
      openApiPaths.filter((routePath) => routePath.startsWith('/api/privacy') || routePath.startsWith('/privacy/')),
      [],
      'OpenAPI spec must exclude Enterprise /privacy routes when Enterprise is disabled/absent',
    )
  }
}

function assertPublicGuidesExcludeEnterprise(appDir: string): void {
  const enterpriseIds = collectPrivateEnterpriseModuleIds(distGuidesDir)
  assert.ok(enterpriseIds.has('data_exit'), 'Monorepo dist guides must identify data_exit as an Enterprise module')
  assert.ok(enterpriseIds.has('privacy'), 'Monorepo dist guides must identify privacy as an Enterprise module')

  for (const fileName of ['module-facts.json', 'module-facts.v2.json'] as const) {
    const factsPath = path.join(appDir, '.ai', 'guides', fileName)
    const raw = fs.readFileSync(factsPath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    assert.equal(raw.includes('@open-mercato/enterprise'), false, `${fileName} must exclude @open-mercato/enterprise`)
    assert.equal(Object.hasOwn(parsed, 'data_exit'), false, `${fileName} must exclude data_exit`)
    assert.equal(Object.hasOwn(parsed, 'privacy'), false, `${fileName} must exclude privacy`)
    assert.ok(parsed.customers, `${fileName} must preserve public customers facts`)
  }

  const modulesGuidesDir = path.join(appDir, '.ai', 'guides', 'modules')
  for (const enterpriseId of enterpriseIds) {
    assert.equal(
      fs.existsSync(path.join(modulesGuidesDir, enterpriseId)),
      false,
      `.ai/guides/modules/${enterpriseId} must not ship in public/disabled scaffolds`,
    )
  }
  const privacyGuide = fs.readFileSync(path.join(appDir, '.ai', 'guides', 'privacy.md'), 'utf8')
  assert.equal(privacyGuide.includes('@open-mercato/enterprise'), false)
}

let enterpriseFixtureRoot: string | undefined
let enterpriseFixtureDir: string

before(() => {
  enterpriseFixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-gdpr-enterprise-fixture-'))
  enterpriseFixtureDir = path.join(enterpriseFixtureRoot, 'enterprise-app')
  scaffoldApp(enterpriseFixtureDir, { OM_ENABLE_ENTERPRISE_MODULES: 'false' })
  // Verify the shipped classic template wires the Data Exit & Privacy Enterprise gates before narrowing to the GDPR fixture.
  const shippedModulesSource = fs.readFileSync(path.join(enterpriseFixtureDir, 'src', 'modules.ts'), 'utf8')
  assert.match(shippedModulesSource, /OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT/)
  assert.match(shippedModulesSource, /OM_ENABLE_ENTERPRISE_MODULES_PRIVACY/)
  assertPublicGuidesExcludeEnterprise(enterpriseFixtureDir)
  fs.writeFileSync(path.join(enterpriseFixtureDir, 'src', 'modules.ts'), GDPR_FIXTURE_MODULES_TS)
  stageWorkspacePackages(enterpriseFixtureDir, { includeEnterprise: true })
  assert.equal(
    fs.existsSync(path.join(enterpriseFixtureDir, 'node_modules', '@open-mercato', 'enterprise')),
    true,
    '@open-mercato/enterprise must be staged for Enterprise toggle verification',
  )
})

after(() => {
  if (enterpriseFixtureRoot) {
    fs.rmSync(enterpriseFixtureRoot, { recursive: true, force: true })
  }
})

test('public-only scaffold/build without @open-mercato/enterprise or registry credentials keeps GDPR workflow inert and excludes private discovery', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-gdpr-public-only-'))
  try {
    const appDir = path.join(tmpRoot, 'public-only-app')
    scaffoldApp(appDir)
    assertPublicGuidesExcludeEnterprise(appDir)

    // Fixture configuration for a public-only install with zero private registry credentials:
    // omit @open-mercato/enterprise from package.json and stage only public OSS packages.
    const pkgJsonPath = path.join(appDir, 'package.json')
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
      dependencies?: Record<string, string>
    }
    delete pkgJson.dependencies?.['@open-mercato/enterprise']
    fs.writeFileSync(pkgJsonPath, `${JSON.stringify(pkgJson, null, 2)}\n`)
    fs.writeFileSync(path.join(appDir, 'src', 'modules.ts'), PUBLIC_ONLY_FIXTURE_MODULES_TS)
    assert.equal(fs.existsSync(path.join(appDir, '.npmrc')), false, 'Public fixture must not carry private registry .npmrc credentials')

    stageWorkspacePackages(appDir, { includeEnterprise: false })
    assert.equal(
      fs.existsSync(path.join(appDir, 'node_modules', '@open-mercato', 'enterprise')),
      false,
      '@open-mercato/enterprise must be absent from node_modules in public-only variant',
    )

    const gen = runMercatoCli(appDir, ['generate'])
    assert.equal(gen.status, 0, `Public-only mercato generate failed:\n${gen.stdout}\n${gen.stderr}`)

    compileRuntimeEntrypointsSmoke(appDir, { expectEnterpriseInBundle: false, forbidEnterpriseStrings: true })
    assertNoGeneratedEnterpriseLeak(appDir, { forbidAllEnterprise: true, forbidPrivacyModule: true })

    const { createResolver } = await import(pathToFileURL(path.join(repoRoot, 'packages', 'cli', 'src', 'lib', 'resolver.ts')).href)
    const { discoverPackageModuleSources } = await import(
      pathToFileURL(path.join(repoRoot, 'packages', 'cli', 'src', 'lib', 'generators', 'module-facts-discovery.ts')).href
    )
    const resolver = createResolver(appDir)
    assert.equal(resolver.isMonorepo(), false, 'Public-only scaffold must resolve in standalone mode')
    const discoveredPackages = resolver.discoverPackages() as Array<{ name: string }>
    assert.equal(
      discoveredPackages.some((pkg) => pkg.name === '@open-mercato/enterprise' || pkg.name.startsWith('@open-mercato/enterprise-')),
      false,
      'Standalone package discovery must exclude @open-mercato/enterprise* in public-only installs',
    )
    const discoveredFactSources = discoverPackageModuleSources(resolver) as Array<{ moduleId: string; from?: string }>
    assert.equal(
      discoveredFactSources.some((src) => src.moduleId === 'data_exit' || src.moduleId === 'privacy' || src.from?.startsWith('@open-mercato/enterprise')),
      false,
      'Module fact discovery must exclude private Enterprise modules in public-only installs',
    )

    const probe = runVariantRuntimeProbe(appDir)
    assert.equal(probe.ossControlApiMatch, 'auth', 'Control OSS API route /auth/users must match')
    assert.equal(probe.ossControlUiMatch, 'auth', 'Control OSS UI route /backend/users must match')
    for (const [routeKey, matchedModule] of Object.entries(probe.matchedApiRoutes)) {
      assert.equal(matchedModule, null, `Public-only build must not expose API route ${routeKey}`)
    }
    for (const [uiPath, matchedModule] of Object.entries(probe.matchedUiRoutes)) {
      assert.equal(matchedModule, null, `Public-only build must not expose UI route ${uiPath}`)
    }
    assert.equal(probe.moduleIds.includes('data_exit'), false)
    assert.equal(probe.moduleIds.includes('privacy'), false)
    assert.equal(Object.hasOwn(probe.cliCommandsByModule, 'data_exit'), false)
    assert.equal(Object.hasOwn(probe.cliCommandsByModule, 'privacy'), false)
    assert.equal(probe.runtimeModuleIds.includes('data_exit'), false)
    for (const queue of DATA_EXIT_WORKER_QUEUES) {
      assert.equal(probe.workerQueues.includes(queue), false, `Public-only build must not register worker queue ${queue}`)
    }
    assert.equal(probe.workerIds.some((id) => id.startsWith('data_exit:') || id.startsWith('privacy:')), false)
    assert.deepEqual(probe.dataExitSchedules, [])
    for (const featureId of DATA_EXIT_ACL_FEATURES) {
      assert.equal(probe.aclFeatureIds.includes(featureId), false, `Public-only build must not register ACL ${featureId}`)
    }
    for (const diKey of DATA_EXIT_DI_KEYS) {
      assert.equal(probe.registeredDiKeys.includes(diKey), false, `Public-only build must not register DI key ${diKey}`)
    }
    for (const ossModule of ['auth', 'customers', 'customer_accounts', 'entities', 'attachments', 'audit_logs', 'query_index', 'search']) {
      assert.equal(probe.privacyModuleIds.includes(ossModule), true, `OSS privacy declaration for ${ossModule} should remain loaded`)
    }

    for (const cliArgs of [
      ['data_exit', '--help'],
      ['data_exit', 'subject-erase', '--help'],
      ['data_exit', 'subject-export', '--help'],
      ['privacy', '--help'],
      ['privacy', 'requests', '--help'],
    ]) {
      const cliRun = runMercatoCli(appDir, cliArgs)
      assert.notEqual(cliRun.status, 0, `Public-only CLI must reject "mercato ${cliArgs.join(' ')}"`)
      assert.match(cliRun.stderr, new RegExp(`Module not found: "${cliArgs[0]}"`))
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('Enterprise-disabled build (OM_ENABLE_ENTERPRISE_MODULES=false) keeps GDPR workflow inert even with @open-mercato/enterprise installed', () => {
  const disabledEnv = { OM_ENABLE_ENTERPRISE_MODULES: 'false' }
  const gen = runMercatoCli(enterpriseFixtureDir, ['generate'], disabledEnv)
  assert.equal(gen.status, 0, `Enterprise-disabled generate failed:\n${gen.stdout}\n${gen.stderr}`)

  compileRuntimeEntrypointsSmoke(enterpriseFixtureDir, { expectEnterpriseInBundle: false })
  assertNoGeneratedEnterpriseLeak(enterpriseFixtureDir, { forbidAllEnterprise: true, forbidPrivacyModule: true })

  const probe = runVariantRuntimeProbe(enterpriseFixtureDir, disabledEnv)
  assert.equal(probe.ossControlApiMatch, 'auth')
  assert.equal(probe.ossControlUiMatch, 'auth')
  for (const [routeKey, matchedModule] of Object.entries(probe.matchedApiRoutes)) {
    assert.equal(matchedModule, null, `Enterprise-disabled build must not expose API route ${routeKey}`)
  }
  for (const [uiPath, matchedModule] of Object.entries(probe.matchedUiRoutes)) {
    assert.equal(matchedModule, null, `Enterprise-disabled build must not expose UI route ${uiPath}`)
  }
  assert.equal(probe.moduleIds.includes('data_exit'), false)
  assert.equal(probe.moduleIds.includes('privacy'), false)
  assert.equal(Object.hasOwn(probe.cliCommandsByModule, 'data_exit'), false)
  assert.equal(Object.hasOwn(probe.cliCommandsByModule, 'privacy'), false)
  assert.equal(probe.workerIds.some((id) => id.startsWith('data_exit:') || id.startsWith('privacy:')), false)
  assert.deepEqual(probe.dataExitSchedules, [])
  for (const featureId of DATA_EXIT_ACL_FEATURES) {
    assert.equal(probe.aclFeatureIds.includes(featureId), false)
  }
  for (const diKey of DATA_EXIT_DI_KEYS) {
    assert.equal(probe.registeredDiKeys.includes(diKey), false)
  }
  for (const ossModule of ['auth', 'customers', 'customer_accounts', 'entities', 'attachments', 'audit_logs', 'query_index', 'search']) {
    assert.equal(probe.privacyModuleIds.includes(ossModule), true)
  }

  const eraseCli = runMercatoCli(enterpriseFixtureDir, ['data_exit', 'subject-erase', '--help'], disabledEnv)
  assert.notEqual(eraseCli.status, 0)
  assert.match(eraseCli.stderr, /Module not found: "data_exit"/)
  const privacyCli = runMercatoCli(enterpriseFixtureDir, ['privacy', 'requests', '--help'], disabledEnv)
  assert.notEqual(privacyCli.status, 0)
  assert.match(privacyCli.stderr, /Module not found: "privacy"/)
})

test('Data Exit disabled under enabled Enterprise (OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT=false) leaves erasure workflow inert', () => {
  const dataExitOffEnv = {
    OM_ENABLE_ENTERPRISE_MODULES: 'true',
    OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT: 'false',
    OM_ENABLE_ENTERPRISE_MODULES_PRIVACY: 'false',
  }
  const gen = runMercatoCli(enterpriseFixtureDir, ['generate'], dataExitOffEnv)
  assert.equal(gen.status, 0, `data_exit-disabled generate failed:\n${gen.stdout}\n${gen.stderr}`)

  compileRuntimeEntrypointsSmoke(enterpriseFixtureDir, { expectEnterpriseInBundle: true })
  assertNoGeneratedEnterpriseLeak(enterpriseFixtureDir, { forbidAllEnterprise: false, forbidPrivacyModule: true })

  const probe = runVariantRuntimeProbe(enterpriseFixtureDir, dataExitOffEnv)
  assert.equal(probe.moduleIds.includes('record_locks'), true, 'Other Enterprise modules remain enabled')
  assert.equal(probe.moduleIds.includes('data_exit'), false, 'data_exit must stay absent when its flag is false')
  assert.equal(Object.hasOwn(probe.cliCommandsByModule, 'data_exit'), false)
  for (const [routeKey, matchedModule] of Object.entries(probe.matchedApiRoutes)) {
    assert.equal(matchedModule, null, `data_exit-disabled build must not expose API route ${routeKey}`)
  }
  for (const uiPath of DATA_EXIT_UI_PROBES) {
    assert.equal(probe.matchedUiRoutes[uiPath], null, `data_exit-disabled build must not expose UI route ${uiPath}`)
  }
  for (const queue of DATA_EXIT_WORKER_QUEUES) {
    assert.equal(probe.workerQueues.includes(queue), false)
  }
  assert.deepEqual(probe.dataExitSchedules, [])
  for (const featureId of DATA_EXIT_ACL_FEATURES) {
    assert.equal(probe.aclFeatureIds.includes(featureId), false)
  }
  for (const diKey of DATA_EXIT_DI_KEYS) {
    assert.equal(probe.registeredDiKeys.includes(diKey), false)
  }

  const eraseCli = runMercatoCli(enterpriseFixtureDir, ['data_exit', 'subject-erase', '--help'], dataExitOffEnv)
  assert.notEqual(eraseCli.status, 0)
  assert.match(eraseCli.stderr, /Module not found: "data_exit"/)
})

test('installed-and-enabled Enterprise control preserves Data Exit erasure routes, CLI, workers, schedulers, UI, ACL, DI, and facts', () => {
  const enabledEnv = {
    OM_ENABLE_ENTERPRISE_MODULES: 'true',
    OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT: 'true',
    OM_ENABLE_ENTERPRISE_MODULES_PRIVACY: 'true',
  }
  const gen = runMercatoCli(enterpriseFixtureDir, ['generate'], enabledEnv)
  assert.equal(gen.status, 0, `Enterprise-enabled generate failed:\n${gen.stdout}\n${gen.stderr}`)

  compileRuntimeEntrypointsSmoke(enterpriseFixtureDir, { expectEnterpriseInBundle: true })

  const probe = runVariantRuntimeProbe(enterpriseFixtureDir, enabledEnv)
  assert.equal(probe.moduleIds.includes('data_exit'), true)
  assert.equal(probe.moduleIds.includes('privacy'), true)
  assert.equal(probe.runtimeModuleIds.includes('data_exit'), true)
  assert.ok(probe.cliCommandsByModule.data_exit?.includes('subject-erase'), 'data_exit CLI must expose subject-erase')
  assert.ok(probe.cliCommandsByModule.data_exit?.includes('subject-export'), 'data_exit CLI must expose subject-export')
  assert.ok(probe.cliCommandsByModule.privacy?.includes('requests'), 'privacy CLI must expose requests')

  for (const [routeKey, matchedModule] of Object.entries(probe.matchedApiRoutes)) {
    assert.equal(matchedModule, 'data_exit', `Installed-and-enabled build must expose API route ${routeKey}`)
  }
  for (const uiPath of DATA_EXIT_UI_PROBES) {
    assert.equal(probe.matchedUiRoutes[uiPath], 'data_exit', `Installed-and-enabled build must expose UI route ${uiPath}`)
  }
  for (const uiPath of ENTERPRISE_PRIVACY_UI_PROBES) {
    assert.equal(probe.matchedUiRoutes[uiPath], 'privacy', `Installed-and-enabled build must expose UI route ${uiPath}`)
  }
  for (const queue of DATA_EXIT_WORKER_QUEUES) {
    assert.equal(probe.workerQueues.includes(queue), true, `Installed-and-enabled build must register queue ${queue}`)
  }
  assert.deepEqual(
    probe.dataExitSchedules.map((entry) => entry.id).sort(),
    [...DATA_EXIT_SCHEDULE_IDS].sort(),
    'Installed-and-enabled build must register both Data Exit schedules via setup.seedDefaults',
  )
  for (const featureId of DATA_EXIT_ACL_FEATURES) {
    assert.equal(probe.aclFeatureIds.includes(featureId), true, `Installed-and-enabled build must register ACL ${featureId}`)
  }
  for (const diKey of DATA_EXIT_DI_KEYS) {
    assert.equal(probe.registeredDiKeys.includes(diKey), true, `Installed-and-enabled build must register DI key ${diKey}`)
  }

  const enabledOpenApi = JSON.parse(
    fs.readFileSync(path.join(enterpriseFixtureDir, '.mercato', 'generated', 'openapi.generated.json'), 'utf8'),
  ) as { paths?: Record<string, unknown> }
  const enabledPaths = Object.keys(enabledOpenApi.paths ?? {})
  assert.ok(
    enabledPaths.some((routePath) => routePath.includes('/data_exit/subjects/erasure')),
    'Installed-and-enabled OpenAPI spec must expose Data Exit subject erasure endpoints',
  )

  const enabledModuleHelp = runMercatoCli(enterpriseFixtureDir, ['data_exit', '--help'], enabledEnv)
  assert.equal(enabledModuleHelp.status, 0, `mercato data_exit --help must succeed:\n${enabledModuleHelp.stderr}`)
  assert.match(enabledModuleHelp.stdout, /subject-erase/)
  assert.match(enabledModuleHelp.stdout, /subject-export/)

  const enabledPrivacyHelp = runMercatoCli(enterpriseFixtureDir, ['privacy', '--help'], enabledEnv)
  assert.equal(enabledPrivacyHelp.status, 0, `mercato privacy --help must succeed:\n${enabledPrivacyHelp.stderr}`)
  assert.match(enabledPrivacyHelp.stdout, /requests/)
  assert.match(enabledPrivacyHelp.stdout, /retention/)

  const enabledEraseCli = runMercatoCli(enterpriseFixtureDir, ['data_exit', 'subject-erase', '--help'], enabledEnv)
  assert.equal(
    enabledEraseCli.status,
    0,
    `Installed-and-enabled CLI must serve "mercato data_exit subject-erase --help":\n${enabledEraseCli.stdout}\n${enabledEraseCli.stderr}`,
  )

  // Verify Enterprise-enabled scaffold preserves Enterprise module facts alongside OSS facts.
  const enterpriseScaffoldDir = path.join(enterpriseFixtureRoot!, 'enterprise-facts-app')
  scaffoldApp(enterpriseScaffoldDir, { OM_ENABLE_ENTERPRISE_MODULES: 'true' })
  const v2Facts = JSON.parse(
    fs.readFileSync(path.join(enterpriseScaffoldDir, '.ai', 'guides', 'module-facts.v2.json'), 'utf8'),
  ) as Record<string, unknown>
  assert.ok(v2Facts.data_exit, 'Enterprise-enabled scaffold must preserve data_exit module facts')
  assert.ok(v2Facts.privacy, 'Enterprise-enabled scaffold must preserve privacy module facts')
})
