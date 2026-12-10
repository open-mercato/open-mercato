import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildAppOnlyPlaywrightFileFilters,
  listAppOwnedIntegrationSpecCandidates,
  listPlaywrightConfigSelectedSpecPaths,
  listPlaywrightSelectedSpecPaths,
  resolveAppOnlySuiteRun,
} from '../integration'
import type { PlaywrightListTarget } from '../integration'

const RUNTIME_REGISTERED_SPEC = 'src/modules/orders/__integration__/TC-APP-001.spec.ts'
const RUNTIME_IMPORTED_SPEC = 'src/modules/orders/__integration__/TC-APP-002.spec.ts'
const CONFIG_PATH = '.ai/qa/tests/playwright.config.ts'
const CUSTOM_CONFIG_PATH = '.ai/qa/tests/custom.config.ts'
const CUSTOM_ROOT_CONFIG_PATH = '.ai/qa/tests/custom-smoke.config.ts'
const CUSTOM_EMPTY_CONFIG_PATH = '.ai/qa/tests/custom-empty.config.ts'
const SMOKE_SPEC = 'smoke/__integration__/TC-SMOKE-001.spec.ts'
const SERVICE_SPEC = 'smoke/__integration__/TC-SERVICE-001.spec.ts'
const REPOSITORY_NODE_MODULES = path.resolve(path.dirname(require.resolve('@playwright/test/package.json')), '..', '..')
const DISCOVERY_MODULE_PATH = path.resolve(__dirname, '..', 'integration-discovery.ts')
const RUNTIME_BASE_URL = 'http://127.0.0.1:5001'

function withoutJestEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => !key.startsWith('JEST_')))
}

function writeProjectFile(projectRoot: string, relativePath: string, contents: string): void {
  const absolutePath = path.join(projectRoot, relativePath)
  mkdirSync(path.dirname(absolutePath), { recursive: true })
  writeFileSync(absolutePath, contents)
}

function createStandaloneProject(): string {
  const projectRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'om-app-only-')))
  symlinkSync(REPOSITORY_NODE_MODULES, path.join(projectRoot, 'node_modules'), 'dir')
  writeProjectFile(projectRoot, 'package.json', JSON.stringify({ name: 'app-only-fixture', private: true }))
  writeProjectFile(
    projectRoot,
    CONFIG_PATH,
    [
      "import { defineConfig } from '@playwright/test'",
      "import path from 'node:path'",
      `import { discoverIntegrationSpecFiles } from ${JSON.stringify(DISCOVERY_MODULE_PATH)}`,
      "const projectRoot = path.resolve(__dirname, '..', '..', '..')",
      "const legacyRoot = path.join(projectRoot, '.ai', 'qa', 'tests', '__legacy_disabled__')",
      'const specPaths = discoverIntegrationSpecFiles(projectRoot, legacyRoot).map((entry) => entry.path)',
      'export default defineConfig({',
      '  testDir: projectRoot,',
      "  testMatch: specPaths.length > 0 ? specPaths : ['.ai/qa/tests/__no_tests__/*.spec.ts'],",
      "  testIgnore: [`${projectRoot}/node_modules/**`],",
      '})',
      '',
    ].join('\n'),
  )
  writeProjectFile(
    projectRoot,
    CUSTOM_CONFIG_PATH,
    [
      "import { defineConfig } from '@playwright/test'",
      "import path from 'node:path'",
      "const projectRoot = path.resolve(__dirname, '..', '..', '..')",
      "export default defineConfig({ testDir: path.join(projectRoot, 'src'), testMatch: ['**/__integration__/*.spec.ts'] })",
      '',
    ].join('\n'),
  )
  writeProjectFile(
    projectRoot,
    CUSTOM_ROOT_CONFIG_PATH,
    [
      "import { defineConfig } from '@playwright/test'",
      "import path from 'node:path'",
      "const projectRoot = path.resolve(__dirname, '..', '..', '..')",
      "export default defineConfig({ testDir: path.join(projectRoot, 'smoke'), testMatch: ['**/__integration__/*.spec.ts'] })",
      '',
    ].join('\n'),
  )
  writeProjectFile(
    projectRoot,
    CUSTOM_EMPTY_CONFIG_PATH,
    [
      "import { defineConfig } from '@playwright/test'",
      "import path from 'node:path'",
      "const projectRoot = path.resolve(__dirname, '..', '..', '..')",
      "export default defineConfig({ testDir: path.join(projectRoot, 'empty'), testMatch: ['**/__integration__/*.spec.ts'] })",
      '',
    ].join('\n'),
  )
  writeProjectFile(projectRoot, 'empty/README.md', 'No app specs yet.\n')
  writeProjectFile(
    projectRoot,
    SMOKE_SPEC,
    ["import { test } from '@playwright/test'", "test('smoke passes', async () => {})", ''].join('\n'),
  )
  writeProjectFile(
    projectRoot,
    SERVICE_SPEC,
    [
      "import { test } from '@playwright/test'",
      "throw new Error('a separate service is required while this spec module loads')",
      "test('needs the separate service', async () => {})",
      '',
    ].join('\n'),
  )
  writeProjectFile(
    projectRoot,
    RUNTIME_REGISTERED_SPEC,
    [
      "import { test } from '@playwright/test'",
      'if (process.env.BASE_URL) {',
      "  test('registers only once the runtime supplies BASE_URL', async () => {})",
      '}',
      '',
    ].join('\n'),
  )
  writeProjectFile(
    projectRoot,
    RUNTIME_IMPORTED_SPEC,
    [
      "import { test } from '@playwright/test'",
      "if (!process.env.BASE_URL) throw new Error('BASE_URL is required while this spec module loads')",
      "test('imports only once the runtime supplies BASE_URL', async () => {})",
      '',
    ].join('\n'),
  )
  return projectRoot
}

describe('test:integration --app-only against a real Playwright config', () => {
  const originalBaseUrl = process.env.BASE_URL
  let projectRoot: string
  let target: PlaywrightListTarget
  const listRegisteredTests = (environment: NodeJS.ProcessEnv, fileFilters: readonly string[]) =>
    listPlaywrightSelectedSpecPaths(withoutJestEnvironment(environment), fileFilters, target)
  const listConfigSelection = (environment: NodeJS.ProcessEnv) =>
    listPlaywrightConfigSelectedSpecPaths(withoutJestEnvironment(environment), target)

  beforeAll(() => {
    delete process.env.BASE_URL
    projectRoot = createStandaloneProject()
    target = { projectRoot, configPath: CONFIG_PATH }
  })

  afterAll(() => {
    if (originalBaseUrl === undefined) {
      delete process.env.BASE_URL
    } else {
      process.env.BASE_URL = originalBaseUrl
    }
    rmSync(projectRoot, { recursive: true, force: true })
  })

  it('cannot import the specs before the runtime supplies BASE_URL', async () => {
    await expect(listRegisteredTests({ ...process.env }, [])).rejects.toThrow('BASE_URL is required')
  }, 60_000)

  it('resolves both runtime-dependent specs from the config file selection without importing them', async () => {
    const candidates = await listAppOwnedIntegrationSpecCandidates(listConfigSelection)
    expect(candidates).toEqual([{ path: RUNTIME_REGISTERED_SPEC }, { path: RUNTIME_IMPORTED_SPEC }])
  }, 60_000)

  it('collects both specs once the runtime environment supplies BASE_URL', async () => {
    const run = await resolveAppOnlySuiteRun(
      [RUNTIME_REGISTERED_SPEC, RUNTIME_IMPORTED_SPEC],
      { commandEnvironment: { ...process.env, BASE_URL: RUNTIME_BASE_URL } },
      listRegisteredTests,
    )
    expect(run?.fileFilters).toHaveLength(2)
    expect(run?.commandEnvironment.BASE_URL).toBe(RUNTIME_BASE_URL)
  }, 60_000)

  it('reports no selection for a custom config that does not use discovery, deferring to the runtime list', async () => {
    const customTarget = { projectRoot, configPath: CUSTOM_CONFIG_PATH }
    await expect(
      listPlaywrightConfigSelectedSpecPaths(withoutJestEnvironment({ ...process.env }), customTarget),
    ).resolves.toBeNull()
    const run = await resolveAppOnlySuiteRun(
      null,
      { commandEnvironment: { ...process.env, BASE_URL: RUNTIME_BASE_URL } },
      (environment, fileFilters) =>
        listPlaywrightSelectedSpecPaths(withoutJestEnvironment(environment), fileFilters, customTarget),
    )
    expect(run?.fileFilters).toHaveLength(2)
  }, 60_000)

  it('applies --filter before importing specs for a custom config without a discovery report', async () => {
    const customTarget = { projectRoot, configPath: CUSTOM_ROOT_CONFIG_PATH }
    const listCustom = (environment: NodeJS.ProcessEnv, fileFilters: readonly string[]) =>
      listPlaywrightSelectedSpecPaths(withoutJestEnvironment(environment), fileFilters, customTarget)
    await expect(listCustom({ ...process.env }, [])).rejects.toThrow('a separate service is required')
    const run = await resolveAppOnlySuiteRun(
      null,
      { commandEnvironment: { ...process.env, BASE_URL: RUNTIME_BASE_URL } },
      listCustom,
      'TC-SMOKE',
    )
    expect(run?.fileFilters).toEqual(buildAppOnlyPlaywrightFileFilters([SMOKE_SPEC]))
  }, 60_000)

  it('fails a mistyped --filter for a custom config without a discovery report, still without importing other specs', async () => {
    const customTarget = { projectRoot, configPath: CUSTOM_ROOT_CONFIG_PATH }
    await expect(
      resolveAppOnlySuiteRun(
        null,
        { commandEnvironment: { ...process.env, BASE_URL: RUNTIME_BASE_URL } },
        (environment, fileFilters) =>
          listPlaywrightSelectedSpecPaths(withoutJestEnvironment(environment), fileFilters, customTarget),
        'TC-SMOKY',
      ),
    ).rejects.toThrow('No app-owned integration specs match filter "TC-SMOKY"')
  }, 60_000)

  it('treats an empty app suite under a custom config without a discovery report as nothing to run', async () => {
    const customTarget = { projectRoot, configPath: CUSTOM_EMPTY_CONFIG_PATH }
    await expect(
      resolveAppOnlySuiteRun(
        null,
        { commandEnvironment: { ...process.env, BASE_URL: RUNTIME_BASE_URL } },
        (environment, fileFilters) =>
          listPlaywrightSelectedSpecPaths(withoutJestEnvironment(environment), fileFilters, customTarget),
      ),
    ).resolves.toBeNull()
  }, 60_000)

  it('enables respectGitIgnore in shared Playwright configs and skips transient .mercato queue.lock directories during collection', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..', '..')
    for (const relativeConfigPath of [
      '.ai/qa/tests/playwright.config.ts',
      'packages/create-app/template/.ai/qa/tests/playwright.config.ts',
      'packages/create-app/agentic/shared/ai/qa/tests/playwright.config.ts',
    ]) {
      const configSource = readFileSync(path.join(repoRoot, relativeConfigPath), 'utf8')
      expect(configSource).toMatch(/\brespectGitIgnore\s*:\s*true\b/)
    }

    const playwrightCli = require.resolve('@playwright/test/cli')
    const scenarios = [
      {
        gitignore: '.mercato\n',
        lockDir: 'apps/mercato/.mercato/queue/cart-mark-abandoned/queue.lock',
        specPath: 'apps/mercato/src/modules/example/__integration__/TC-LOCK-SAFE.spec.ts',
      },
      {
        gitignore: '.mercato/*\n!.mercato/railway.json\n',
        lockDir: '.mercato/queue/cart-mark-abandoned/queue.lock',
        specPath: 'src/modules/orders/__integration__/TC-LOCK-SAFE.spec.ts',
      },
    ]

    for (const scenario of scenarios) {
      const fixtureRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'om-pw-gitignore-')))
      try {
        symlinkSync(REPOSITORY_NODE_MODULES, path.join(fixtureRoot, 'node_modules'), 'dir')
        writeProjectFile(fixtureRoot, '.gitignore', scenario.gitignore)
        mkdirSync(path.join(fixtureRoot, scenario.lockDir), { recursive: true })
        writeProjectFile(
          fixtureRoot,
          scenario.specPath,
          ["import { test } from '@playwright/test'", "test('collects without scanning queue.lock', async () => {})", ''].join('\n'),
        )
        const preloadPath = path.join(fixtureRoot, 'fail-on-queue-lock-scandir.cjs')
        writeFileSync(
          preloadPath,
          [
            "const fs = require('node:fs')",
            'const originalReaddir = fs.readdir',
            'fs.readdir = function patchedReaddir(target, ...rest) {',
            "  if (String(target).endsWith('queue.lock')) {",
            '    const cb = rest[rest.length - 1]',
            "    const err = Object.assign(new Error(`ENOENT: no such file or directory, scandir '${target}'`), { code: 'ENOENT' })",
            "    if (typeof cb === 'function') return process.nextTick(() => cb(err))",
            '    throw err',
            '  }',
            '  return originalReaddir.call(this, target, ...rest)',
            '}',
            '',
          ].join('\n'),
        )
        const configPath = path.join(fixtureRoot, 'playwright.config.ts')
        writeFileSync(
          configPath,
          [
            "import { defineConfig } from '@playwright/test'",
            'export default defineConfig({',
            `  testDir: ${JSON.stringify(fixtureRoot)},`,
            '  respectGitIgnore: true,',
            `  testMatch: [${JSON.stringify(scenario.specPath)}],`,
            '})',
            '',
          ].join('\n'),
        )

        const env = {
          ...withoutJestEnvironment(process.env),
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preloadPath}`].filter(Boolean).join(' '),
        }
        const result = spawnSync(
          process.execPath,
          [playwrightCli, 'test', '--config', configPath, '--list'],
          { cwd: fixtureRoot, env, encoding: 'utf8' },
        )
        expect(result.status).toBe(0)
        expect(result.stdout).toContain(scenario.specPath)
      } finally {
        rmSync(fixtureRoot, { recursive: true, force: true })
      }
    }
  }, 60_000)
})
