import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  findDiskScanningGuardTests,
  findFilesReferencingDeletedFiles,
  findManifestProbeTests,
  findTestsReferencingDeletedFiles,
  isIgnoredForUnitTests,
  isTestMatchAnchoredToRootDir,
  isRootUnitTestInfraPath,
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
  assert.equal(isIgnoredForUnitTests('__integration__/smoke.spec.ts'), true)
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

test('isWorkspaceFullTestTrigger detects jest config/setup and tsconfig files, not package.json', () => {
  assert.equal(isWorkspaceFullTestTrigger('package.json'), false)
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

test('isRootUnitTestInfraPath matches root test infrastructure files and root tsconfigs only', () => {
  const matching = [
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'turbo.json',
    'jest.config.base.cjs',
    'jest.setup.ts',
    'jest.dom.setup.ts',
    'scripts/jest-mikroorm-transformer.cjs',
    'scripts/jest-typescript-resolver.cjs',
    'tsconfig.json',
    'tsconfig.base.json',
    'tsconfig.build.json',
    './package.json',
    'scripts\\jest-mikroorm-transformer.cjs',
  ]
  for (const file of matching) {
    assert.equal(isRootUnitTestInfraPath(file), true, `expected ${file} to match`)
  }

  const nonMatching = [
    'packages/core/package.json',
    'packages/core/tsconfig.json',
    'packages/core/jest.config.cjs',
    'scripts/ci/run-related-unit-tests.mts',
    '.github/workflows/ci.yml',
    'README.md',
    '',
  ]
  for (const file of nonMatching) {
    assert.equal(isRootUnitTestInfraPath(file), false, `expected ${file} not to match`)
  }
})

test('planRelatedUnitTests plans 0 runs for an integration-spec-only PR (even when guards exist)', () => {
  const root = createFixtureRepo()
  try {
    writeFile(
      root,
      'packages/core/src/__tests__/local-guard.test.ts',
      "import fs from 'node:fs'\nfs.readFileSync('foo', 'utf8')\n",
    )
    const plan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: [
        'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts',
        'packages/core/src/modules/configs/__integration__/helpers/fixtures.ts',
        'apps/mercato/src/modules/auth/__integration__/TC-AUTH-001.spec.ts',
      ],
    })
    assert.deepEqual(plan, {
      fullSuite: false,
      jestRuns: [],
      nonJestWorkspaces: [],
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
      fullSuite: false,
      jestRuns: [],
      nonJestWorkspaces: [],
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests runs related mode with absolute file paths', () => {
  const root = createFixtureRepo()
  try {
    const plan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: [
        'packages/core/src/modules/configs/index.ts',
      ],
    })
    assert.deepEqual(plan, {
      fullSuite: false,
      jestRuns: [
        {
          workspaceDir: 'packages/core',
          packageName: '@open-mercato/core',
          mode: 'related',
          files: [path.resolve(root, 'packages/core/src/modules/configs/index.ts')],
          areaModulePaths: [],
          guardTestPaths: [],
          extraRoots: [],
          forceExit: false,
        },
      ],
      nonJestWorkspaces: [],
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests runs only the owning and consumer tests that still import a deleted file', () => {
  const root = createFixtureRepo()
  try {
    writeFile(root, 'packages/core/src/modules/configs/__tests__/deleted-file.test.ts', "import '../deleted-file'\n")
    writeFile(root, 'packages/core/src/modules/configs/__tests__/unrelated.test.ts', "import '../index'\n")
    writeFile(root, 'packages/checkout/src/__tests__/uses-deleted.test.ts', "jest.mock('@open-mercato/core/modules/configs/deleted-file')\n")
    writeFile(root, 'packages/checkout/src/__tests__/other.test.ts', "import '@open-mercato/core/modules/configs/deleted-file-v2'\n")
    writeFile(
      root,
      'packages/checkout/package.json',
      JSON.stringify({ name: '@open-mercato/checkout', dependencies: { '@open-mercato/core': 'workspace:*' } }),
    )
    writeFile(root, 'packages/checkout/jest.config.cjs', "module.exports = { testMatch: ['<rootDir>/src/**/*.test.ts'] }\n")
    writeFile(
      root,
      'packages/channel-demo/package.json',
      JSON.stringify({ name: '@open-mercato/channel-demo', dependencies: { '@open-mercato/checkout': 'workspace:*' } }),
    )
    writeFile(root, 'packages/channel-demo/jest.config.cjs', "module.exports = { testMatch: ['<rootDir>/src/**/*.test.ts'] }\n")

    for (const changedFiles of [
      ['packages/core/src/modules/configs/deleted-file.ts'],
      ['packages/core/src/modules/configs/deleted-file.ts', 'packages/core/src/modules/configs/index.ts'],
    ]) {
      const plan = planRelatedUnitTests({ repoRoot: root, changedFiles })
      assert.equal(plan.fullSuite, false)
      assert.ok(plan.jestRuns.every((run) => run.mode === 'related'))
      assert.deepEqual(
        plan.jestRuns
          .filter((run) => run.guardTestPaths.length > 0)
          .map(({ workspaceDir, guardTestPaths }) => ({ workspaceDir, guardTestPaths })),
        [
          { workspaceDir: 'packages/checkout', guardTestPaths: ['src/__tests__/uses-deleted.test.ts'] },
          { workspaceDir: 'packages/core', guardTestPaths: ['src/modules/configs/__tests__/deleted-file.test.ts'] },
        ],
      )
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('findTestsReferencingDeletedFiles matches the specifiers that still name a deleted file', () => {
  const root = createFixtureRepo()
  try {
    const tests: Record<string, string> = {
      'src/modules/configs/foo/__tests__/via-dot-dot-index.test.ts': "import '../index'\n",
      'src/modules/configs/foo/via-dot-index.test.ts': "import './index'\n",
      'src/modules/configs/__tests__/via-directory.test.ts': "import '../foo'\n",
      'src/modules/configs/__tests__/via-explicit-index.test.ts': "import '../foo/index'\n",
      'src/modules/configs/__tests__/via-explicit-index-ext.test.ts': "import '../foo/index.ts'\n",
      'src/modules/configs/__tests__/via-package.test.ts': "jest.mock('@open-mercato/core/modules/configs/foo')\n",
      'src/modules/configs/__tests__/sibling-name.test.ts': "import '../foobar'\n",
      'src/modules/configs/__tests__/deleted-module.test.ts': "import '../gone.ts'\n",
      'src/modules/configs/__tests__/longer-name.test.ts': "import '../gone-v2'\n",
      'src/__tests__/entry-by-name.test.ts': "import '@open-mercato/core'\n",
      'src/__tests__/entry-subpath.test.ts': "import '@open-mercato/core/modules/catalog'\n",
      'src/__tests__/unrelated-src.test.ts': "import '../../../create-app/src/other'\n",
      'src/modules/catalog/__tests__/catalog.test.ts': "import '../service'\n",
    }
    for (const [file, content] of Object.entries(tests)) writeFile(root, `packages/core/${file}`, content)

    assert.deepEqual(
      [...findTestsReferencingDeletedFiles(root, 'packages/core', ['packages/core/src/modules/configs/foo/index.ts'])].sort(),
      [
        'src/modules/configs/__tests__/via-directory.test.ts',
        'src/modules/configs/__tests__/via-explicit-index-ext.test.ts',
        'src/modules/configs/__tests__/via-explicit-index.test.ts',
        'src/modules/configs/__tests__/via-package.test.ts',
        'src/modules/configs/foo/__tests__/via-dot-dot-index.test.ts',
        'src/modules/configs/foo/via-dot-index.test.ts',
      ].sort(),
    )
    assert.deepEqual(
      findTestsReferencingDeletedFiles(root, 'packages/core', ['packages/core/src/modules/configs/gone.ts']),
      ['src/modules/configs/__tests__/deleted-module.test.ts'],
    )
    assert.deepEqual(
      findTestsReferencingDeletedFiles(root, 'packages/core', ['packages/core/src/index.ts']).filter((file) =>
        file.startsWith('src/__tests__/'),
      ),
      ['src/__tests__/entry-by-name.test.ts'],
    )
    assert.deepEqual(
      findTestsReferencingDeletedFiles(root, 'packages/core', ['packages/create-app/src/index.ts']).filter((file) =>
        file.startsWith('src/__tests__/'),
      ),
      [],
      'a package entry is matched by its package.json name, never by an arbitrary /src path',
    )
    assert.deepEqual(
      findTestsReferencingDeletedFiles(root, 'packages/core', ['packages/core/src/modules/configs/__tests__/old.test.ts']),
      [],
    )
    assert.deepEqual(findTestsReferencingDeletedFiles(root, 'packages/core', []), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

const EXPORT_PROBE_TEST = `import { execFileSync } from 'node:child_process'
import path from 'node:path'
const PROBE = path.join(__dirname, 'fixtures', 'resolve-export.mjs')
export const resolveFromPackage = (specifier: string) => execFileSync(process.execPath, [PROBE, specifier]).toString()
`

function writeSharedExportProbe(root: string): void {
  writeFile(root, 'packages/shared/package.json', JSON.stringify({ name: '@open-mercato/shared' }))
  writeFile(root, 'packages/shared/jest.config.cjs', "module.exports = { testMatch: ['<rootDir>/src/**/*.test.ts'] }\n")
  writeFile(root, 'packages/shared/src/lib/money/index.ts', 'export {}\n')
  writeFile(root, 'packages/shared/src/lib/money/__tests__/packageExports.test.ts', EXPORT_PROBE_TEST)
  writeFile(root, 'packages/shared/src/lib/money/__tests__/money.test.ts', "import '../index'\n")
}

test('planRelatedUnitTests runs the runtime manifest probes on a manifest-only edit', () => {
  const root = createFixtureRepo()
  try {
    writeSharedExportProbe(root)
    writeFile(root, 'packages/shared/src/lib/__tests__/reads-manifest.test.ts', "import pkg from '../../../package.json'\n")
    writeFile(root, 'packages/shared/src/lib/__tests__/resolves.test.ts', "require.resolve('@open-mercato/shared/lib/money')\n")

    assert.deepEqual(findManifestProbeTests(root, 'packages/shared'), [
      'src/lib/__tests__/reads-manifest.test.ts',
      'src/lib/__tests__/resolves.test.ts',
      'src/lib/money/__tests__/packageExports.test.ts',
    ].sort((a, b) => a.localeCompare(b)))

    const plan = planRelatedUnitTests({ repoRoot: root, changedFiles: ['packages/shared/package.json'] })
    assert.equal(plan.fullSuite, false)
    const sharedRun = plan.jestRuns.find((run) => run.workspaceDir === 'packages/shared')
    assert.ok(sharedRun, JSON.stringify(plan.jestRuns))
    assert.equal(sharedRun.mode, 'related')
    assert.ok(sharedRun.guardTestPaths.includes('src/lib/money/__tests__/packageExports.test.ts'))
    assert.ok(!sharedRun.guardTestPaths.includes('src/lib/money/__tests__/money.test.ts'))

    const sourceOnly = planRelatedUnitTests({ repoRoot: root, changedFiles: ['packages/shared/src/lib/money/index.ts'] })
    const sourceOnlyRun = sourceOnly.jestRuns.find((run) => run.workspaceDir === 'packages/shared')
    assert.ok(sourceOnlyRun)
    assert.ok(!sourceOnlyRun.guardTestPaths.includes('src/lib/money/__tests__/packageExports.test.ts'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests selects the tests that reach a deleted child-process fixture directly or through a helper', () => {
  const root = createFixtureRepo()
  try {
    writeSharedExportProbe(root)
    writeFile(
      root,
      'packages/shared/src/lib/testing/probe.ts',
      "import path from 'node:path'\nexport const probePath = path.join(__dirname, 'fixtures', 'spawn-probe.mjs')\n",
    )
    writeFile(root, 'packages/shared/src/lib/testing/helper.ts', "export { default } from '../money/legacy'\n")
    writeFile(root, 'packages/shared/src/lib/testing/unrelated.ts', "export * from '../money/legacy-v2'\n")
    writeFile(root, 'packages/shared/src/lib/testing/__tests__/spawn.test.ts', "import { probePath } from '../probe'\n")

    const fixture = 'packages/shared/src/lib/money/__tests__/fixtures/resolve-export.mjs'
    const direct = planRelatedUnitTests({ repoRoot: root, changedFiles: [fixture] })
    const directRun = direct.jestRuns.find((run) => run.workspaceDir === 'packages/shared')
    assert.ok(directRun, JSON.stringify(direct.jestRuns))
    assert.deepEqual(directRun.guardTestPaths, ['src/lib/money/__tests__/packageExports.test.ts'])

    const helperFixture = 'packages/shared/src/lib/testing/fixtures/spawn-probe.mjs'
    const indirect = planRelatedUnitTests({ repoRoot: root, changedFiles: [helperFixture] })
    const indirectRun = indirect.jestRuns.find((run) => run.workspaceDir === 'packages/shared')
    assert.ok(indirectRun, JSON.stringify(indirect.jestRuns))
    assert.equal(indirectRun.mode, 'related')
    assert.deepEqual(indirectRun.files, [path.join(root, 'packages/shared/src/lib/testing/probe.ts')])

    const deletedModule = findFilesReferencingDeletedFiles(root, 'packages/shared', ['packages/shared/src/lib/money/legacy.ts'])
    assert.deepEqual(deletedModule.sourcePaths, [path.join(root, 'packages/shared/src/lib/testing/helper.ts')])
    assert.deepEqual(deletedModule.testPaths, [])

    writeFile(root, 'packages/core/src/lib/uses-shared.ts', "import '@open-mercato/shared/lib/money/legacy'\n")
    writeFile(root, 'packages/core/src/lib/uses-other.ts', "import '@open-mercato/shared/lib/money/legacy-v2'\n")
    assert.deepEqual(
      findFilesReferencingDeletedFiles(root, 'packages/core', ['packages/shared/src/lib/money/legacy.ts']).sourcePaths,
      [path.join(root, 'packages/core/src/lib/uses-shared.ts')],
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests propagates changed files to direct and transitive consumers via package.json and jest.config.cjs', () => {
  const root = createFixtureRepo()
  try {
    // packages/shared (changed)
    writeFile(root, 'packages/shared/package.json', JSON.stringify({ name: '@open-mercato/shared' }))
    writeFile(root, 'packages/shared/jest.config.cjs', 'module.exports = {}\n')
    writeFile(root, 'packages/shared/src/util.ts', 'export const x = 1\n')

    // packages/core depends on @open-mercato/shared via package.json dependencies
    writeFile(
      root,
      'packages/core/package.json',
      JSON.stringify({
        name: '@open-mercato/core',
        dependencies: { '@open-mercato/shared': 'workspace:*' },
      }),
    )

    // packages/checkout maps ../core/src/$1 in jest.config.cjs (no package.json dep on core)
    writeFile(
      root,
      'packages/checkout/package.json',
      JSON.stringify({ name: '@open-mercato/checkout' }),
    )
    writeFile(
      root,
      'packages/checkout/jest.config.cjs',
      "module.exports = {\n  moduleNameMapper: { '^@open-mercato/core/(.*)$': '<rootDir>/../core/src/$1' },\n  testMatch: [\n    // anchored to this package\n    '<rootDir>/src/**/__tests__/**/*.test.(ts|tsx)',\n  ],\n}\n",
    )
    writeFile(
      root,
      'packages/core/jest.config.cjs',
      "module.exports = { testMatch: ['<rootDir>/src/**/__tests__/**/*.test.ts'] }\n",
    )

    // packages/channel-demo references @open-mercato/checkout in peerDependencies
    writeFile(
      root,
      'packages/channel-demo/package.json',
      JSON.stringify({
        name: '@open-mercato/channel-demo',
        peerDependencies: { '@open-mercato/checkout': 'workspace:*' },
      }),
    )
    writeFile(root, 'packages/channel-demo/jest.config.cjs', 'module.exports = {}\n')

    // apps/mercato maps ../../packages/core/src/$1 in jest.config.cjs
    writeFile(
      root,
      'apps/mercato/jest.config.cjs',
      "module.exports = { moduleNameMapper: { '^@open-mercato/core/(.*)$': '<rootDir>/../../packages/core/src/$1' } }\n",
    )

    // packages/ui has NO relationship to shared/core/checkout -> must be skipped
    const plan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/shared/src/util.ts'],
    })

    const expectedFiles = [path.resolve(root, 'packages/shared/src/util.ts')]
    assert.deepEqual(
      plan.jestRuns.map((run) => run.workspaceDir),
      [
        'apps/mercato',
        'packages/channel-demo',
        'packages/checkout',
        'packages/core',
        'packages/shared',
      ],
    )
    const runsByWorkspace = new Map(plan.jestRuns.map((run) => [run.workspaceDir, run]))

    const sharedRun = runsByWorkspace.get('packages/shared')!
    assert.equal(sharedRun.mode, 'related')
    assert.deepEqual(sharedRun.files, expectedFiles)
    assert.deepEqual(sharedRun.extraRoots, [])

    const coreRun = runsByWorkspace.get('packages/core')!
    assert.equal(coreRun.mode, 'related')
    assert.deepEqual(coreRun.files, expectedFiles)
    assert.deepEqual(coreRun.extraRoots, ['packages/shared/src'])

    const checkoutRun = runsByWorkspace.get('packages/checkout')!
    assert.equal(checkoutRun.mode, 'related')
    assert.deepEqual(checkoutRun.files, expectedFiles)
    assert.deepEqual(checkoutRun.extraRoots, ['packages/core/src', 'packages/shared/src'])

    for (const workspaceDir of ['apps/mercato', 'packages/channel-demo']) {
      const run = runsByWorkspace.get(workspaceDir)!
      assert.equal(run.mode, 'full', `${workspaceDir} has no <rootDir>-anchored testMatch, so it falls back to its full suite`)
      assert.deepEqual(run.files, [])
      assert.deepEqual(run.extraRoots, [])
    }

    // Verify cycles in consumer graph do not hang
    writeFile(
      root,
      'packages/shared/jest.config.cjs',
      "module.exports = { moduleNameMapper: { '^@open-mercato/core/(.*)$': '<rootDir>/../core/src/$1' } }\n",
    )
    const cyclicPlan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/core/src/modules/configs/index.ts'],
    })
    assert.ok(cyclicPlan.jestRuns.some((run) => run.workspaceDir === 'packages/shared'))
    assert.ok(cyclicPlan.jestRuns.some((run) => run.workspaceDir === 'packages/checkout'))
    assert.ok(!cyclicPlan.jestRuns.some((run) => run.workspaceDir === 'packages/ui'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('isTestMatchAnchoredToRootDir accepts only testMatch entries anchored to <rootDir>/', () => {
  assert.equal(isTestMatchAnchoredToRootDir("module.exports = { testMatch: ['<rootDir>/src/**/__tests__/**/*.test.(ts|tsx)'] }"), true)
  assert.equal(isTestMatchAnchoredToRootDir("module.exports = { testMatch: ['**/__tests__/**/*.test.ts', '**/__tests__/**/*.test.tsx'] }"), false)
  assert.equal(isTestMatchAnchoredToRootDir("module.exports = { testMatch: ['<rootDir>/src/**/*.test.ts', '**/*.spec.ts'] }"), false)
  assert.equal(isTestMatchAnchoredToRootDir("module.exports = { testRegex: '.*\\.test\\.ts$' }"), false)
  assert.equal(isTestMatchAnchoredToRootDir('module.exports = {}'), false)
  assert.equal(isTestMatchAnchoredToRootDir(null), false)
})

test('findDiskScanningGuardTests discovers package-root and changed-module guards, detects async scanners, excludes temp-dir-only tests and REPO_WIDE_GUARDS', () => {
  const root = createFixtureRepo()
  try {
    // Package-root disk-scanning guard (should be included)
    writeFile(
      root,
      'packages/core/src/__tests__/local-audit.test.ts',
      "import fs from 'node:fs'\nconst text = fs.readFileSync('a.ts', 'utf8')\n",
    )
    // Package-root .guard.test.ts without readFileSync (should be included)
    writeFile(
      root,
      'packages/core/src/__tests__/naming.guard.test.ts',
      'test("guard", () => { expect(true).toBe(true) })\n',
    )
    // Package-root test using mkdtempSync + readFileSync (should be excluded)
    writeFile(
      root,
      'packages/core/src/__tests__/temp-fixture.test.ts',
      "import fs from 'node:fs'\nconst dir = fs.mkdtempSync('x')\nfs.readFileSync(dir, 'utf8')\n",
    )
    // Package-root test using mkdtempSync that also scans the repo via __dirname (should be included)
    writeFile(
      root,
      'packages/core/src/__tests__/temp-and-repo.test.ts',
      "import fs from 'node:fs'\nimport path from 'node:path'\nconst dir = fs.mkdtempSync('x')\nfs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8')\n",
    )
    // Package-root async fs/promises scanner (should be included)
    writeFile(
      root,
      'packages/core/src/__tests__/async-scan.test.ts',
      "import { readFile } from 'node:fs/promises'\nawait readFile('a.ts', 'utf8')\n",
    )
    // Package-root fs.promises.readdir scanner (should be included)
    writeFile(
      root,
      'packages/core/src/__tests__/promises-readdir.test.ts',
      "import fs from 'node:fs'\nawait fs.promises.readdir('src')\n",
    )
    // Package-root regular test (should be excluded)
    writeFile(
      root,
      'packages/core/src/__tests__/regular.test.ts',
      'test("regular", () => { expect(1 + 1).toBe(2) })\n',
    )
    // Package-root guard already listed in REPO_WIDE_GUARDS (should be excluded)
    writeFile(
      root,
      'packages/core/src/__tests__/already-repo-wide.test.ts',
      "import fs from 'node:fs'\nfs.readdirSync('src')\n",
    )
    writeFile(
      root,
      'scripts/repo-wide-guards.mjs',
      `export const REPO_WIDE_GUARDS = [
  {
    workspace: '@open-mercato/core',
    workspaceDir: 'packages/core',
    tests: [
      { path: 'src/__tests__/already-repo-wide.test.ts', scans: 'repo' },
    ],
  },
]
export const CROSS_PACKAGE_EXCEPTIONS = []
`,
    )
    // src/modules/__tests__/ disk-scanning guard (should be included)
    writeFile(
      root,
      'packages/core/src/modules/__tests__/modules-check.test.tsx',
      "import { globSync } from 'glob'\nglobSync('**/*.ts')\n",
    )
    // Changed module nested guard (should be included when configs changes)
    writeFile(
      root,
      'packages/core/src/modules/configs/lib/__tests__/configs-scan.test.ts',
      "import fs from 'node:fs'\nfs.readdirSync(__dirname)\n",
    )
    // Untouched module guard (should NOT be included when only configs changes)
    writeFile(
      root,
      'packages/core/src/modules/catalog/__tests__/catalog-scan.test.ts',
      "import fs from 'node:fs'\nfs.readFileSync(__dirname, 'utf8')\n",
    )
    // Non-module package (packages/ui has no src/modules/)
    writeFile(
      root,
      'packages/ui/src/primitives/__tests__/no-deprecated.test.ts',
      "import fs from 'node:fs'\nfs.readFileSync('x', 'utf8')\n",
    )

    const coreGuards = findDiskScanningGuardTests(root, 'packages/core', [
      'src/modules/configs/index.ts',
    ])
    assert.deepEqual(coreGuards, [
      'src/__tests__/async-scan.test.ts',
      'src/__tests__/local-audit.test.ts',
      'src/__tests__/naming.guard.test.ts',
      'src/__tests__/promises-readdir.test.ts',
      'src/__tests__/temp-and-repo.test.ts',
      'src/modules/__tests__/modules-check.test.tsx',
      'src/modules/configs/lib/__tests__/configs-scan.test.ts',
    ])

    const uiGuards = findDiskScanningGuardTests(root, 'packages/ui', ['src/Button.tsx'])
    assert.deepEqual(uiGuards, ['src/primitives/__tests__/no-deprecated.test.ts'])

    // Empty changedFilesInWorkspace returns []
    assert.deepEqual(findDiskScanningGuardTests(root, 'packages/core', []), [])

    // Verify planRelatedUnitTests populates guardTestPaths in related mode and omits in full mode
    const relatedPlan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/core/src/modules/configs/index.ts'],
    })
    assert.equal(relatedPlan.jestRuns.length, 1)
    assert.deepEqual(relatedPlan.jestRuns[0].guardTestPaths, coreGuards)

    const fullPlan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/core/jest.config.cjs'],
    })
    assert.equal(fullPlan.jestRuns.length, 1)
    assert.equal(fullPlan.jestRuns[0].mode, 'full')
    assert.deepEqual(fullPlan.jestRuns[0].guardTestPaths, [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests switches to full mode on a jest.config edit for that workspace only', () => {
  const root = createFixtureRepo()
  try {
    const plan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/core/jest.config.cjs', 'packages/ui/src/Button.tsx'],
    })
    assert.deepEqual(plan, {
      fullSuite: false,
      jestRuns: [
        {
          workspaceDir: 'packages/core',
          packageName: '@open-mercato/core',
          mode: 'full',
          files: [],
          areaModulePaths: [],
          guardTestPaths: [],
          extraRoots: [],
          forceExit: false,
        },
        {
          workspaceDir: 'packages/ui',
          packageName: '@open-mercato/ui',
          mode: 'related',
          files: [
            path.resolve(root, 'packages/core/jest.config.cjs'),
            path.resolve(root, 'packages/ui/src/Button.tsx'),
          ],
          areaModulePaths: [],
          guardTestPaths: [],
          extraRoots: [],
          forceExit: false,
        },
      ],
      nonJestWorkspaces: [],
    })

    const pkgJsonPlan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/ui/package.json', 'packages/ui/src/Button.tsx'],
    })
    assert.equal(pkgJsonPlan.jestRuns.length, 1)
    assert.equal(pkgJsonPlan.jestRuns[0].workspaceDir, 'packages/ui')
    assert.equal(pkgJsonPlan.jestRuns[0].mode, 'related')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests sets fullSuite=true when root test infrastructure changes', () => {
  const root = createFixtureRepo()
  try {
    for (const infraFile of [
      'package.json',
      'yarn.lock',
      'jest.config.base.cjs',
      'scripts/jest-mikroorm-transformer.cjs',
      'tsconfig.base.json',
    ]) {
      const plan = planRelatedUnitTests({
        repoRoot: root,
        changedFiles: [infraFile, 'packages/core/src/modules/configs/index.ts'],
      })
      assert.deepEqual(
        plan,
        {
          fullSuite: true,
          jestRuns: [],
          nonJestWorkspaces: [],
        },
        `expected fullSuite=true for ${infraFile}`,
      )
    }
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
      fullSuite: false,
      jestRuns: [
        {
          workspaceDir: 'packages/core',
          packageName: '@open-mercato/core',
          mode: 'related',
          files: [],
          areaModulePaths: ['src/modules/catalog/', 'src/modules/customers/'],
          guardTestPaths: [],
          extraRoots: [],
          forceExit: false,
        },
        {
          workspaceDir: 'packages/ui',
          packageName: '@open-mercato/ui',
          mode: 'related',
          files: [path.resolve(root, 'packages/ui/src/Button.tsx')],
          areaModulePaths: [],
          guardTestPaths: [],
          extraRoots: [],
          forceExit: false,
        },
      ],
      nonJestWorkspaces: [],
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
      fullSuite: false,
      jestRuns: [
        {
          workspaceDir: 'packages/ai-assistant',
          packageName: '@open-mercato/ai-assistant',
          mode: 'related',
          files: [path.resolve(root, 'packages/ai-assistant/src/tools/index.ts')],
          areaModulePaths: [],
          guardTestPaths: [],
          extraRoots: [],
          forceExit: true,
        },
      ],
      nonJestWorkspaces: [],
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests leaves create-app to the ci.yml parity step and runs eslint-plugin-ds as non-Jest', () => {
  const root = createFixtureRepo()
  try {
    const createAppDirect = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: [
        'packages/create-app/template/src/modules/example/__integration__/TC-EX-001.spec.ts',
        'packages/create-app/src/index.ts',
      ],
    })
    assert.deepEqual(createAppDirect.nonJestWorkspaces, [])

    const appMercatoChange = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['apps/mercato/src/app/page.tsx'],
    })
    assert.deepEqual(appMercatoChange.nonJestWorkspaces, [])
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

test('planRelatedUnitTests omits runRootScriptsTests (ci.yml runs yarn test:scripts unconditionally)', () => {
  const root = createFixtureRepo()
  try {
    const scriptsPlan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['scripts/ci/resolve-ci-scope.mts', '.github/workflows/ci.yml'],
    })
    assert.equal('runRootScriptsTests' in scriptsPlan, false)
    assert.deepEqual(scriptsPlan, {
      fullSuite: false,
      jestRuns: [],
      nonJestWorkspaces: [],
    })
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
      fullSuite: false,
      jestRuns: [
        {
          workspaceDir: 'packages/core',
          packageName: '@open-mercato/core',
          mode: 'related',
          files: [path.resolve(root, 'packages/core/src/modules/configs/index.ts')],
          areaModulePaths: ['src/modules/catalog/'],
          guardTestPaths: [],
          extraRoots: [],
          forceExit: false,
        },
      ],
      nonJestWorkspaces: [],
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

test('planRelatedUnitTests onlyWorkspace keeps that workspace and turns a root-infra full suite into its full run', () => {
  const root = createFixtureRepo()
  try {
    const related = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/core/src/modules/configs/index.ts', 'packages/ui/src/Button.tsx'],
      onlyWorkspace: 'packages/core',
    })
    assert.equal(related.fullSuite, false)
    assert.deepEqual(related.jestRuns.map((run) => [run.workspaceDir, run.mode]), [['packages/core', 'related']])
    assert.deepEqual(related.nonJestWorkspaces, [])

    const untouched = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/ui/src/Button.tsx'],
      onlyWorkspace: 'packages/core',
    })
    assert.deepEqual(untouched, { fullSuite: false, jestRuns: [], nonJestWorkspaces: [] })

    const infra = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['jest.setup.ts'],
      onlyWorkspace: 'packages/core/',
    })
    assert.equal(infra.fullSuite, false)
    assert.deepEqual(infra.jestRuns.map((run) => [run.workspaceDir, run.mode]), [['packages/core', 'full']])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests onlyWorkspace with areaModules runs the area module tests even when that workspace has no changed file', () => {
  const root = createFixtureRepo()
  try {
    const plan = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/ui/src/Button.tsx'],
      areaModules: ['catalog', 'customers'],
      onlyWorkspace: 'packages/core',
    })
    assert.deepEqual(plan, {
      fullSuite: false,
      jestRuns: [
        {
          workspaceDir: 'packages/core',
          packageName: '@open-mercato/core',
          mode: 'related',
          files: [],
          areaModulePaths: ['src/modules/catalog/', 'src/modules/customers/'],
          guardTestPaths: [],
          extraRoots: [],
          forceExit: false,
        },
      ],
      nonJestWorkspaces: [],
    })

    const docsOnly = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['README.md'],
      areaModules: ['catalog'],
      onlyWorkspace: 'packages/core',
    })
    assert.deepEqual(docsOnly.jestRuns.map((run) => run.areaModulePaths), [['src/modules/catalog/']])

    const otherWorkspaceArea = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/ui/src/Button.tsx'],
      areaModules: ['tools'],
      onlyWorkspace: 'packages/core',
    })
    assert.deepEqual(otherWorkspaceArea, { fullSuite: false, jestRuns: [], nonJestWorkspaces: [] })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('CLI --workspace and --workspace= restrict the dry-run plan to one workspace', () => {
  const root = createFixtureRepo()
  try {
    const changedFile = path.join(root, 'changed.txt')
    fs.writeFileSync(changedFile, ['packages/core/src/modules/configs/index.ts', 'packages/ui/src/Button.tsx'].join('\n'), 'utf8')
    const runDryRun = (workspaceArgs: string[]) => {
      const result = spawnSync(
        process.execPath,
        [runnerPath, '--repo-root', root, '--changed-files-file', changedFile, ...workspaceArgs, '--dry-run'],
        { encoding: 'utf8' },
      )
      assert.equal(result.status, 0, result.stderr)
      return JSON.parse(result.stdout) as { fullSuite: boolean; jestRuns: { workspaceDir: string }[]; nonJestWorkspaces: unknown[] }
    }

    const unrestricted = runDryRun([])
    assert.deepEqual(unrestricted.jestRuns.map((run) => run.workspaceDir), ['packages/core', 'packages/ui'])

    for (const workspaceArgs of [['--workspace', 'packages/core'], ['--workspace=packages/core']]) {
      const plan = runDryRun(workspaceArgs)
      assert.equal(plan.fullSuite, false)
      assert.deepEqual(plan.jestRuns.map((run) => run.workspaceDir), ['packages/core'], workspaceArgs.join(' '))
      assert.deepEqual(plan.nonJestWorkspaces, [])
    }

    const missingValue = spawnSync(process.execPath, [runnerPath, '--repo-root', root, '--changed-files-file', changedFile, '--workspace'], { encoding: 'utf8' })
    assert.notEqual(missingValue.status, 0)
    assert.match(missingValue.stderr, /--workspace requires a workspace directory argument/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('planRelatedUnitTests schedules packed.smoke.test.ts when shared, kms-driver-vault, or search-token-provider-postgres changes', () => {
  const root = createFixtureRepo()
  try {
    writeFile(
      root,
      'packages/kms-driver-vault/package.json',
      JSON.stringify({ name: '@open-mercato/kms-driver-vault' }),
    )
    writeFile(root, 'packages/kms-driver-vault/src/index.ts', 'export {}\n')

    writeFile(
      root,
      'packages/search-token-provider-postgres/package.json',
      JSON.stringify({ name: '@open-mercato/search-token-provider-postgres' }),
    )
    writeFile(
      root,
      'packages/search-token-provider-postgres/jest.config.cjs',
      "module.exports = { testMatch: ['<rootDir>/src/**/__tests__/**/*.test.ts'] }\n",
    )
    writeFile(root, 'packages/search-token-provider-postgres/src/read.ts', 'export {}\n')
    writeFile(
      root,
      'packages/search-token-provider-postgres/src/__tests__/packed.smoke.test.ts',
      "import { readdirSync } from 'node:fs'\nconst root = __dirname\nreaddirSync(root)\n",
    )

    writeFile(
      root,
      'packages/shared/package.json',
      JSON.stringify({
        name: '@open-mercato/shared',
        dependencies: {
          '@open-mercato/search-token-provider-postgres': 'workspace:*',
          '@open-mercato/kms-driver-vault': 'workspace:*',
        },
      }),
    )
    writeFile(
      root,
      'packages/shared/jest.config.cjs',
      "module.exports = { testMatch: ['<rootDir>/src/**/__tests__/**/*.test.ts'] }\n",
    )
    writeFile(root, 'packages/shared/src/lib/search/tokenProvider.ts', 'export {}\n')

    for (const changedFile of [
      'packages/shared/src/lib/search/tokenProvider.ts',
      'packages/kms-driver-vault/src/index.ts',
      'packages/search-token-provider-postgres/src/read.ts',
    ]) {
      const plan = planRelatedUnitTests({
        repoRoot: root,
        changedFiles: [changedFile],
      })
      const providerRun = plan.jestRuns.find(
        (run) => run.workspaceDir === 'packages/search-token-provider-postgres',
      )
      assert.ok(providerRun, `expected provider workspace run when ${changedFile} changes`)
      assert.equal(providerRun.mode, 'related')
      assert.deepEqual(providerRun.guardTestPaths, ['src/__tests__/packed.smoke.test.ts'])
    }

    const smokeSelfEdit = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/search-token-provider-postgres/src/__tests__/packed.smoke.test.ts'],
    })
    const smokeSelfRun = smokeSelfEdit.jestRuns.find(
      (run) => run.workspaceDir === 'packages/search-token-provider-postgres',
    )
    assert.ok(smokeSelfRun, 'expected provider workspace run when packed.smoke.test.ts itself changes')
    assert.deepEqual(smokeSelfRun.files, [
      path.resolve(root, 'packages/search-token-provider-postgres/src/__tests__/packed.smoke.test.ts'),
    ])
    assert.deepEqual(smokeSelfRun.guardTestPaths, [])

    const unrelated = planRelatedUnitTests({
      repoRoot: root,
      changedFiles: ['packages/ui/src/Button.tsx'],
    })
    assert.equal(
      unrelated.jestRuns.some((run) => run.workspaceDir === 'packages/search-token-provider-postgres'),
      false,
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
