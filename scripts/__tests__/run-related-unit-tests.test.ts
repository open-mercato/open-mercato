import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  isIgnoredForUnitTests,
  isWorkspaceFullTestTrigger,
  planRelatedUnitTests,
  workspaceDirForFile,
} from '../ci/run-related-unit-tests.mts'

const runnerPath = fileURLToPath(new URL('../ci/run-related-unit-tests.mts', import.meta.url))

function writeFile(root: string, relativePath: string, content = ''): void {
  const fullPath = path.join(root, relativePath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, content, 'utf8')
}

function createFixtureRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-related-unit-tests-'))

  // Jest workspaces
  writeFile(root, 'packages/core/package.json', JSON.stringify({ name: '@open-mercato/core' }))
  writeFile(root, 'packages/core/jest.config.cjs', 'module.exports = {}\n')
  writeFile(root, 'packages/core/src/modules/configs/index.ts', 'export {}\n')
  writeFile(root, 'packages/core/src/modules/catalog/index.ts', 'export {}\n')
  writeFile(root, 'packages/core/src/modules/customers/index.ts', 'export {}\n')

  writeFile(
    root,
    'packages/ai-assistant/package.json',
    JSON.stringify({ name: '@open-mercato/ai-assistant' }),
  )
  writeFile(root, 'packages/ai-assistant/jest.config.cjs', 'module.exports = {}\n')
  writeFile(root, 'packages/ai-assistant/src/tools/index.ts', 'export {}\n')

  writeFile(root, 'packages/ui/package.json', JSON.stringify({ name: '@open-mercato/ui' }))
  writeFile(root, 'packages/ui/jest.config.cjs', 'module.exports = {}\n')
  writeFile(root, 'packages/ui/src/Button.tsx', 'export const Button = () => null\n')

  writeFile(root, 'apps/mercato/package.json', JSON.stringify({ name: '@open-mercato/app' }))
  writeFile(root, 'apps/mercato/jest.config.cjs', 'module.exports = {}\n')
  writeFile(root, 'apps/mercato/src/app/page.tsx', 'export default function Page() { return null }\n')

  // Non-Jest workspaces
  writeFile(root, 'packages/create-app/package.json', JSON.stringify({ name: 'create-mercato-app' }))
  writeFile(root, 'packages/create-app/src/index.ts', 'export {}\n')
  writeFile(
    root,
    'packages/create-app/template/src/modules/example/__integration__/TC-EX-001.spec.ts',
    'export {}\n',
  )

  writeFile(
    root,
    'packages/eslint-plugin-ds/package.json',
    JSON.stringify({ name: '@open-mercato/eslint-plugin-ds' }),
  )
  writeFile(root, 'packages/eslint-plugin-ds/src/rules/no-raw-color.ts', 'export {}\n')

  writeFile(root, 'apps/docs/package.json', JSON.stringify({ name: 'open-mercato-docs' }))
  writeFile(root, 'apps/docs/docs/guide.mdx', '# Guide\n')

  return root
}

test('isIgnoredForUnitTests ignores integration specs (except create-app template), docs, .ai, and markdown', () => {
  assert.equal(
    isIgnoredForUnitTests('packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'),
    true,
  )
  assert.equal(
    isIgnoredForUnitTests('apps/mercato/src/modules/auth/__integration__/helpers/login.ts'),
    true,
  )
  assert.equal(
    isIgnoredForUnitTests('__integration__/smoke.spec.ts'),
    true,
  )
  assert.equal(
    isIgnoredForUnitTests(
      'packages/create-app/template/src/modules/example/__integration__/TC-EX-001.spec.ts',
    ),
    false,
  )
  assert.equal(isIgnoredForUnitTests('apps/docs/docs/intro.mdx'), true)
  assert.equal(isIgnoredForUnitTests('.ai/specs/2026-12-01-example.md'), true)
  assert.equal(isIgnoredForUnitTests('.ai/qa/tests/playwright.config.ts'), true)
  assert.equal(isIgnoredForUnitTests('README.md'), true)
  assert.equal(isIgnoredForUnitTests('packages/core/AGENTS.md'), true)
  assert.equal(isIgnoredForUnitTests('packages/core/src/modules/configs/index.ts'), false)
  assert.equal(isIgnoredForUnitTests('scripts/ci/resolve-ci-scope.mts'), false)
})

test('workspaceDirForFile resolves packages/* and apps/* and returns null for root paths', () => {
  assert.equal(workspaceDirForFile('packages/core/src/modules/configs/index.ts'), 'packages/core')
  assert.equal(workspaceDirForFile('./apps/mercato/src/app/page.tsx'), 'apps/mercato')
  assert.equal(workspaceDirForFile('packages\\ui\\src\\Button.tsx'), 'packages/ui')
  assert.equal(workspaceDirForFile('scripts/ci/run-related-unit-tests.mts'), null)
  assert.equal(workspaceDirForFile('.github/workflows/ci.yml'), null)
  assert.equal(workspaceDirForFile('package.json'), null)
})

test('isWorkspaceFullTestTrigger detects package.json, jest config/setup, and tsconfig files', () => {
  assert.equal(isWorkspaceFullTestTrigger('package.json'), true)
  assert.equal(isWorkspaceFullTestTrigger('jest.config.cjs'), true)
  assert.equal(isWorkspaceFullTestTrigger('jest.config.ts'), true)
  assert.equal(isWorkspaceFullTestTrigger('jest.setup.ts'), true)
  assert.equal(isWorkspaceFullTestTrigger('jest.polyfills.setup.js'), true)
  assert.equal(isWorkspaceFullTestTrigger('tsconfig.json'), true)
  assert.equal(isWorkspaceFullTestTrigger('tsconfig.build.json'), true)
  assert.equal(isWorkspaceFullTestTrigger('src/index.ts'), false)
  assert.equal(isWorkspaceFullTestTrigger('src/package.json'), false)
  assert.equal(isWorkspaceFullTestTrigger('src/jest.config.cjs'), false)
})

test('planRelatedUnitTests plans 0 runs for an integration-spec-only PR', () => {
  const root = createFixtureRepo()
  try {
    const plan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: [
        'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts',
        'packages/core/src/modules/configs/__integration__/helpers/fixtures.ts',
        'apps/mercato/src/modules/auth/__integration__/TC-AUTH-001.spec.ts',
      ],
    })
    assert.deepEqual(plan, {
      jestRuns: [],
      nonJestWorkspaces: [],
      runRootScriptsTests: false,
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests plans 0 runs for a docs-only PR', () => {
  const root = createFixtureRepo()
  try {
    const plan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: [
        'apps/docs/docs/guide.mdx',
        '.ai/specs/some-spec.md',
        '.ai/qa/README.md',
        'README.md',
        'packages/core/AGENTS.md',
      ],
    })
    assert.deepEqual(plan, {
      jestRuns: [],
      nonJestWorkspaces: [],
      runRootScriptsTests: false,
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests runs related mode for a single changed source file in packages/core and skips deleted files', () => {
  const root = createFixtureRepo()
  try {
    const plan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: [
        'packages/core/src/modules/configs/index.ts',
        'packages/core/src/modules/configs/deleted-file.ts',
      ],
    })
    assert.deepEqual(plan, {
      jestRuns: [
        {
          workspaceDir: 'packages/core',
          packageName: '@open-mercato/core',
          mode: 'related',
          files: ['src/modules/configs/index.ts'],
          areaModulePaths: [],
          forceExit: false,
        },
      ],
      nonJestWorkspaces: [],
      runRootScriptsTests: false,
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests switches to full mode on jest.config or package.json edit for that workspace only', () => {
  const root = createFixtureRepo()
  try {
    const plan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: [
        'packages/core/jest.config.cjs',
        'packages/ui/src/Button.tsx',
      ],
    })
    assert.deepEqual(plan, {
      jestRuns: [
        {
          workspaceDir: 'packages/core',
          packageName: '@open-mercato/core',
          mode: 'full',
          files: [],
          areaModulePaths: [],
          forceExit: false,
        },
        {
          workspaceDir: 'packages/ui',
          packageName: '@open-mercato/ui',
          mode: 'related',
          files: ['src/Button.tsx'],
          areaModulePaths: [],
          forceExit: false,
        },
      ],
      nonJestWorkspaces: [],
      runRootScriptsTests: false,
    })

    const pkgJsonPlan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/ui/package.json'],
    })
    assert.equal(pkgJsonPlan.jestRuns.length, 1)
    assert.equal(pkgJsonPlan.jestRuns[0].workspaceDir, 'packages/ui')
    assert.equal(pkgJsonPlan.jestRuns[0].mode, 'full')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests expands ci-area:* areaModules to existing src/modules/<id>/ paths', () => {
  const root = createFixtureRepo()
  try {
    const plan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/ui/src/Button.tsx'],
      areaModules: ['catalog', 'customers', 'nonexistent_module'],
    })
    assert.deepEqual(plan, {
      jestRuns: [
        {
          workspaceDir: 'packages/core',
          packageName: '@open-mercato/core',
          mode: 'related',
          files: [],
          areaModulePaths: ['src/modules/catalog/', 'src/modules/customers/'],
          forceExit: false,
        },
        {
          workspaceDir: 'packages/ui',
          packageName: '@open-mercato/ui',
          mode: 'related',
          files: ['src/Button.tsx'],
          areaModulePaths: [],
          forceExit: false,
        },
      ],
      nonJestWorkspaces: [],
      runRootScriptsTests: false,
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests sets forceExit for packages/ai-assistant', () => {
  const root = createFixtureRepo()
  try {
    const plan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/ai-assistant/src/tools/index.ts'],
    })
    assert.deepEqual(plan, {
      jestRuns: [
        {
          workspaceDir: 'packages/ai-assistant',
          packageName: '@open-mercato/ai-assistant',
          mode: 'related',
          files: ['src/tools/index.ts'],
          areaModulePaths: [],
          forceExit: true,
        },
      ],
      nonJestWorkspaces: [],
      runRootScriptsTests: false,
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests includes non-Jest workspaces create-app and eslint-plugin-ds appropriately', () => {
  const root = createFixtureRepo()
  try {
    const createAppDirect = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: [
        'packages/create-app/template/src/modules/example/__integration__/TC-EX-001.spec.ts',
      ],
    })
    assert.deepEqual(createAppDirect.nonJestWorkspaces, [
      { workspaceDir: 'packages/create-app', packageName: 'create-mercato-app' },
    ])

    const appMercatoChange = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['apps/mercato/src/app/page.tsx'],
    })
    assert.deepEqual(appMercatoChange.nonJestWorkspaces, [
      { workspaceDir: 'packages/create-app', packageName: 'create-mercato-app' },
    ])
    assert.equal(appMercatoChange.jestRuns.length, 1)
    assert.equal(appMercatoChange.jestRuns[0].workspaceDir, 'apps/mercato')

    const dsPluginChange = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/eslint-plugin-ds/src/rules/no-raw-color.ts'],
    })
    assert.deepEqual(dsPluginChange.nonJestWorkspaces, [
      { workspaceDir: 'packages/eslint-plugin-ds', packageName: '@open-mercato/eslint-plugin-ds' },
    ])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests enables runRootScriptsTests for scripts/ and .github/ changes', () => {
  const root = createFixtureRepo()
  try {
    const scriptsPlan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['scripts/ci/resolve-ci-scope.mts'],
    })
    assert.equal(scriptsPlan.runRootScriptsTests, true)
    assert.deepEqual(scriptsPlan.jestRuns, [])
    assert.deepEqual(scriptsPlan.nonJestWorkspaces, [])

    const githubPlan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['.github/workflows/ci.yml'],
    })
    assert.equal(githubPlan.runRootScriptsTests, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('CLI --dry-run prints JSON plan and exits 0 when no runs are planned', () => {
  const root = createFixtureRepo()
  try {
    const changedFile = path.join(root, 'changed.txt')
    fs.writeFileSync(
      changedFile,
      [
        'packages/core/src/modules/configs/index.ts',
        'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts',
      ].join('\n'),
      'utf8',
    )

    const dryRun = spawnSync(
      process.execPath,
      [
        runnerPath,
        '--repo-root',
        root,
        '--changed-files-file',
        changedFile,
        '--area-modules',
        'catalog',
        '--dry-run',
      ],
      { encoding: 'utf8' },
    )
    assert.equal(dryRun.status, 0, dryRun.stderr)
    const parsed = JSON.parse(dryRun.stdout)
    assert.deepEqual(parsed, {
      jestRuns: [
        {
          workspaceDir: 'packages/core',
          packageName: '@open-mercato/core',
          mode: 'related',
          files: ['src/modules/configs/index.ts'],
          areaModulePaths: ['src/modules/catalog/'],
          forceExit: false,
        },
      ],
      nonJestWorkspaces: [],
      runRootScriptsTests: false,
    })

    const specOnlyFile = path.join(root, 'spec-only.txt')
    fs.writeFileSync(
      specOnlyFile,
      'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts\n',
      'utf8',
    )
    const zeroRuns = spawnSync(
      process.execPath,
      [runnerPath, '--repo-root', root, '--changed-files-file', specOnlyFile],
      { encoding: 'utf8' },
    )
    assert.equal(zeroRuns.status, 0, zeroRuns.stderr)
    assert.match(zeroRuns.stdout, /No unit test runs planned/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
