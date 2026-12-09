import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ALLOWLISTED_PACKAGES,
  DEFAULT_BASE_REF,
  DEFAULT_MAX_FILES,
  computeScope,
  explicitChangedFiles,
  isInScopePath,
  parseArgs,
  parseChangedLineRanges,
  readChangedEntries,
  readChangedFiles,
  readChangedLineRanges,
  selectScopedFiles,
} from '../stryker/scope.mjs'

const scopeScript = fileURLToPath(new URL('../stryker/scope.mjs', import.meta.url))

test('discovers exact mutation ranges across a real Git diff larger than 1 MiB', () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'stryker-large-diff-'))
  const runGit = (args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8', timeout: 10_000 })
  try {
    runGit(['init', '--quiet'])
    runGit(['config', 'user.name', 'Scope regression'])
    runGit(['config', 'user.email', 'scope@example.test'])
    runGit(['config', 'commit.gpgsign', 'false'])
    const sourceDirectory = path.join(repository, 'packages/shared/src/lib')
    fs.mkdirSync(sourceDirectory, { recursive: true })
    fs.writeFileSync(path.join(sourceDirectory, 'alpha.ts'), 'export const alpha = 1\n')
    fs.writeFileSync(path.join(sourceDirectory, 'zebra.ts'), 'export const zebra = 1\n')
    runGit(['add', '.'])
    runGit(['commit', '--quiet', '-m', 'base'])
    const base = runGit(['rev-parse', 'HEAD']).trim()
    fs.writeFileSync(path.join(sourceDirectory, 'alpha.ts'), 'export const alpha = 2\n')
    const irrelevantText = 'irrelevant text that must not consume the Git output buffer\n'.repeat(40_000)
    assert.ok(Buffer.byteLength(irrelevantText) > 1024 * 1024)
    fs.writeFileSync(path.join(sourceDirectory, 'notes.md'), irrelevantText)
    fs.writeFileSync(path.join(sourceDirectory, 'zebra.ts'), 'export const zebra = 2\nexport const added = true\n')
    runGit(['add', '.'])
    runGit(['commit', '--quiet', '-m', 'large diff'])
    const temporaryDirectory = path.join(repository, 'temporary')
    fs.mkdirSync(temporaryDirectory)
    const environment = { ...process.env, TMPDIR: temporaryDirectory, TMP: temporaryDirectory, TEMP: temporaryDirectory }

    const output = execFileSync(process.execPath, [scopeScript, '--base', base], {
      cwd: repository,
      env: environment,
      encoding: 'utf8',
      timeout: 10_000,
    })

    assert.deepEqual(JSON.parse(output), {
      include: [{ package: 'shared', mutate: 'src/lib/alpha.ts:1-1,src/lib/zebra.ts:1-2' }],
    })
    assert.deepEqual(fs.readdirSync(temporaryDirectory), [])

    const failed = spawnSync(process.execPath, [scopeScript, '--base', 'missing-base'], {
      cwd: repository,
      env: environment,
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.equal(failed.error, undefined)
    assert.notEqual(failed.status, 0)
    assert.equal(failed.stdout, '')
    assert.match(failed.stderr, /missing-base/)
    assert.deepEqual(fs.readdirSync(temporaryDirectory), [])
  } finally {
    fs.rmSync(repository, { recursive: true, force: true })
  }
})

test('includes an in-scope business-logic file from an allowlisted package', () => {
  const { matrix } = computeScope(['packages/shared/src/lib/boolean.ts'])

  assert.deepEqual(matrix.include, [{ package: 'shared', mutate: 'src/lib/boolean.ts' }])
})

test('excludes .tsx files — rendering is covered by UI tests, not mutation scoring', () => {
  const { matrix } = computeScope([
    'packages/shared/src/modules/widgets/Panel.tsx',
    'packages/shared/src/lib/boolean.ts',
  ])

  assert.deepEqual(matrix.include, [{ package: 'shared', mutate: 'src/lib/boolean.ts' }])
})

test('excludes api/ route handlers', () => {
  const { matrix } = computeScope(['packages/shared/src/modules/things/api/list.ts'])

  assert.deepEqual(matrix.include, [])
})

test('excludes tests, mocks, type declarations, migrations, generated and testing helpers', () => {
  const { matrix } = computeScope([
    'packages/shared/src/lib/__tests__/boolean.test.ts',
    'packages/shared/src/lib/__mocks__/clock.ts',
    'packages/shared/src/lib/boolean.test.ts',
    'packages/shared/src/lib/boolean.spec.ts',
    'packages/shared/src/lib/types.d.ts',
    'packages/shared/src/modules/things/migrations/0001-init.ts',
    'packages/shared/src/modules/things/generated/ids.ts',
    'packages/shared/src/lib/testing/fixtures.ts',
  ])

  assert.deepEqual(matrix.include, [])
})

test('excludes files outside the allowlisted packages', () => {
  const { matrix } = computeScope([
    'packages/core/src/lib/thing.ts',
    'apps/mercato/src/lib/thing.ts',
    'scripts/stryker/scope.mjs',
    'packages/shared/src/lib/boolean.ts',
  ])

  assert.deepEqual(matrix.include, [{ package: 'shared', mutate: 'src/lib/boolean.ts' }])
})

test('excludes paths outside src/lib, src/modules and src/security', () => {
  const { matrix } = computeScope([
    'packages/shared/src/index.ts',
    'packages/shared/jest.config.cjs',
    'packages/shared/src/types/foo.ts',
  ])

  assert.deepEqual(matrix.include, [])
})

test('an empty diff yields an empty matrix rather than a synthetic entry', () => {
  assert.deepEqual(computeScope([]).matrix, { include: [] })
  assert.deepEqual(computeScope([]).dropped, [])
})

test('caps the mutate list and reports exactly what was dropped', () => {
  const changed = Array.from(
    { length: DEFAULT_MAX_FILES + 3 },
    (_unused, index) => `packages/shared/src/lib/file-${String(index).padStart(3, '0')}.ts`,
  )

  const { matrix, dropped } = computeScope(changed)
  const kept = matrix.include[0].mutate.split(',')

  assert.equal(kept.length, DEFAULT_MAX_FILES)
  assert.equal(dropped.length, 1)
  assert.equal(dropped[0].package, 'shared')
  assert.deepEqual(dropped[0].files, [
    'src/lib/file-025.ts',
    'src/lib/file-026.ts',
    'src/lib/file-027.ts',
  ])
  assert.equal(kept.length + dropped[0].files.length, changed.length)
})

test('sorts deterministically and de-duplicates repeated paths', () => {
  const { matrix } = computeScope([
    'packages/shared/src/lib/zebra.ts',
    'packages/shared/src/lib/alpha.ts',
    'packages/shared/src/lib/zebra.ts',
  ])

  assert.deepEqual(matrix.include, [
    { package: 'shared', mutate: 'src/lib/alpha.ts,src/lib/zebra.ts' },
  ])
})

test('groups by package and orders packages deterministically', () => {
  const { matrix } = computeScope(
    ['packages/ui/src/lib/b.ts', 'packages/shared/src/lib/a.ts'],
    { allowlist: ['shared', 'ui'] },
  )

  assert.deepEqual(matrix.include, [
    { package: 'shared', mutate: 'src/lib/a.ts' },
    { package: 'ui', mutate: 'src/lib/b.ts' },
  ])
})

test('asks git to exclude deleted files, which Stryker cannot mutate', () => {
  const calls = []
  const runGit = (args) => {
    calls.push(args)
    return 'packages/shared/src/lib/boolean.ts\n\n'
  }

  const files = readChangedFiles('origin/develop', runGit)

  assert.deepEqual(files, ['packages/shared/src/lib/boolean.ts'])
  assert.deepEqual(calls, [['diff', '--name-only', '--diff-filter=d', 'origin/develop...HEAD']])
})

test('isInScopePath rejects non-string and empty input instead of throwing', () => {
  assert.equal(isInScopePath(undefined), false)
  assert.equal(isInScopePath(''), false)
  assert.equal(isInScopePath('src/lib/boolean.ts'), true)
})

test('parses the base ref and defaults it', () => {
  assert.deepEqual(parseArgs([]), { base: DEFAULT_BASE_REF, package: null, mutate: null })
  assert.deepEqual(parseArgs(['--base', 'origin/main']), {
    base: 'origin/main',
    package: null,
    mutate: null,
  })
})

test('exposes no flag it does not act on', () => {
  assert.deepEqual(Object.keys(parseArgs([])), ['base', 'package', 'mutate'])
})

test('the shipped allowlist is explicit about which packages are measured', () => {
  assert.ok(Array.isArray(ALLOWLISTED_PACKAGES))
  assert.ok(ALLOWLISTED_PACKAGES.includes('shared'))
})

test('drops a changed path carrying shell metacharacters before it can reach the matrix', () => {
  const { matrix } = computeScope([
    'packages/shared/src/lib/pwn$(id > /tmp/om-pwn.txt).ts',
    'packages/shared/src/lib/boolean.ts',
  ])

  assert.deepEqual(matrix.include, [{ package: 'shared', mutate: 'src/lib/boolean.ts' }])
})

test('rejects every shell metacharacter class in a source path', () => {
  const hostileNames = [
    'pwn$(id).ts',
    'pwn`id`.ts',
    'pwn;id.ts',
    'pwn|id.ts',
    'pwn&id.ts',
    'pwn>out.ts',
    'pwn<in.ts',
    "pwn'quote.ts",
    'pwn"quote.ts',
    'pwn id.ts',
    'pwn\tid.ts',
    'pwn\nid.ts',
    'pwn*glob.ts',
    'pwn?glob.ts',
    'pwn{brace}.ts',
    'pwn\\escape.ts',
    'pwn!bang.ts',
    'pwn#hash.ts',
    'pwn~tilde.ts',
  ]

  for (const name of hostileNames) {
    assert.equal(
      isInScopePath(`src/lib/${name}`),
      false,
      `expected src/lib/${name} to be rejected as an unsafe path`,
    )
    assert.deepEqual(
      computeScope([`packages/shared/src/lib/${name}`]).matrix.include,
      [],
      `expected packages/shared/src/lib/${name} to produce an empty matrix`,
    )
  }
})

test('still accepts the square brackets of Next.js dynamic route segments', () => {
  assert.equal(isInScopePath('src/modules/auth/backend/roles/[id]/edit/page.meta.ts'), true)
})

test('a manual dispatch selection is filtered by the same scope rules as a diff', () => {
  const changed = explicitChangedFiles('shared', 'src/lib/boolean.ts, src/lib/number.ts')

  assert.deepEqual(changed, [
    'packages/shared/src/lib/boolean.ts',
    'packages/shared/src/lib/number.ts',
  ])
  assert.deepEqual(computeScope(changed).matrix.include, [
    { package: 'shared', mutate: 'src/lib/boolean.ts,src/lib/number.ts' },
  ])
})

test('a manual dispatch cannot mutate a non-allowlisted package or an out-of-scope file', () => {
  assert.deepEqual(
    computeScope(explicitChangedFiles('core', 'src/lib/thing.ts')).matrix.include,
    [],
  )
  assert.deepEqual(
    computeScope(explicitChangedFiles('shared', 'src/lib/thing.test.ts')).matrix.include,
    [],
  )
  assert.deepEqual(
    computeScope(explicitChangedFiles('shared', 'src/lib/pwn$(id).ts')).matrix.include,
    [],
  )
})

test('an empty dispatch selection yields no work rather than mutating everything', () => {
  assert.deepEqual(explicitChangedFiles('shared', ''), [])
  assert.deepEqual(explicitChangedFiles('', 'src/lib/boolean.ts'), [])
})

test('parseArgs reads the dispatch package and mutate selection', () => {
  const args = parseArgs(['--package', 'shared', '--mutate', 'src/lib/boolean.ts'])

  assert.equal(args.package, 'shared')
  assert.equal(args.mutate, 'src/lib/boolean.ts')
})

test('parseArgs leaves the dispatch selection null for a plain diff run', () => {
  const args = parseArgs(['--base', 'origin/main'])

  assert.equal(args.base, 'origin/main')
  assert.equal(args.package, null)
  assert.equal(args.mutate, null)
})

test('parseChangedLineRanges keeps added and modified lines per file and merges adjacent hunks', () => {
  const diff = [
    'diff --git a/packages/shared/src/lib/a.ts b/packages/shared/src/lib/a.ts',
    '--- a/packages/shared/src/lib/a.ts',
    '+++ b/packages/shared/src/lib/a.ts',
    '@@ -10,2 +10,3 @@ export function a() {',
    '@@ -20 +21 @@',
    '@@ -21,0 +22,2 @@',
    '@@ -40,3 +43,0 @@',
    'diff --git a/packages/shared/src/lib/b.ts b/packages/shared/src/lib/b.ts',
    '--- /dev/null',
    '+++ b/packages/shared/src/lib/b.ts',
    '@@ -0,0 +1,5 @@',
  ].join('\n')

  const ranges = parseChangedLineRanges(diff)

  assert.deepEqual(ranges.get('packages/shared/src/lib/a.ts'), [
    { start: 10, end: 12 },
    { start: 21, end: 23 },
  ])
  assert.deepEqual(ranges.get('packages/shared/src/lib/b.ts'), [{ start: 1, end: 5 }])
})

test('parseChangedLineRanges records nothing for a file whose hunks only delete lines', () => {
  const diff = ['+++ b/packages/shared/src/lib/a.ts', '@@ -5,3 +4,0 @@'].join('\n')

  assert.equal(parseChangedLineRanges(diff).has('packages/shared/src/lib/a.ts'), false)
})

test('with changed lines, mutates only the changed ranges instead of whole files', () => {
  const changedLines = new Map([
    ['packages/shared/src/lib/crud/factory.ts', [{ start: 120, end: 131 }, { start: 900, end: 900 }]],
    ['packages/shared/src/lib/boolean.ts', [{ start: 1, end: 4 }]],
  ])

  const { matrix } = computeScope(
    ['packages/shared/src/lib/crud/factory.ts', 'packages/shared/src/lib/boolean.ts'],
    { changedLines },
  )

  assert.deepEqual(matrix.include, [
    {
      package: 'shared',
      mutate: 'src/lib/boolean.ts:1-4,src/lib/crud/factory.ts:120-131,src/lib/crud/factory.ts:900-900',
    },
  ])
})

test('with changed lines, a file with no added lines (pure deletion or rename) is not mutated', () => {
  const { matrix } = computeScope(['packages/shared/src/lib/boolean.ts'], { changedLines: new Map() })

  assert.deepEqual(matrix.include, [])
})

test('readChangedLineRanges skips invoking git when no in-scope paths are selected', () => {
  let called = false
  const runGit = () => {
    called = true
    return ''
  }

  const ranges = readChangedLineRanges('origin/main', runGit, [])

  assert.equal(called, false)
  assert.equal(ranges.size, 0)
})

test('readChangedLineRanges narrows git diff to literal pathspecs when paths are provided', () => {
  const calls = []
  const runGit = (args) => {
    calls.push(args)
    return [
      '+++ b/packages/shared/src/modules/auth/backend/roles/[id]/edit/page.meta.ts',
      '@@ -1,0 +1,2 @@',
    ].join('\n')
  }

  const targetPath = 'packages/shared/src/modules/auth/backend/roles/[id]/edit/page.meta.ts'
  const ranges = readChangedLineRanges('origin/main', runGit, [targetPath])

  assert.deepEqual(calls, [
    [
      'diff',
      '--unified=0',
      '--no-color',
      '--no-ext-diff',
      '--diff-filter=d',
      'origin/main...HEAD',
      '--',
      `:(top,literal)${targetPath}`,
    ],
  ])
  assert.deepEqual(ranges.get(targetPath), [{ start: 1, end: 2 }])
})

test('selectScopedFiles returns kept and truncated files deterministically per allowlisted package', () => {
  const selected = selectScopedFiles(
    [
      'packages/core/src/lib/ignored.ts',
      'packages/shared/src/lib/zebra.ts',
      'packages/shared/src/lib/alpha.ts',
      'packages/shared/src/lib/alpha.ts',
    ],
    { maxFiles: 1 },
  )

  assert.deepEqual(selected, [
    {
      packageName: 'shared',
      kept: ['src/lib/alpha.ts'],
      truncated: ['src/lib/zebra.ts'],
    },
  ])
})

test('readChangedEntries parses modified, renamed, and copied entries from NUL-delimited status output', () => {
  const calls = []
  const runGit = (args) => {
    calls.push(args)
    return [
      'M',
      'packages/shared/src/lib/boolean.ts',
      'R100',
      'packages/shared/src/lib/old.ts',
      'packages/shared/src/lib/renamed.ts',
      'R082',
      'packages/shared/src/lib/old-edited.ts',
      'packages/shared/src/lib/edited.ts',
      'C100',
      'packages/shared/src/lib/src.ts',
      'packages/shared/src/lib/copied.ts',
      '',
    ].join('\0')
  }

  const { files, renameSources } = readChangedEntries('origin/main', runGit)

  assert.deepEqual(calls, [['diff', '--name-status', '-z', '--diff-filter=d', 'origin/main...HEAD']])
  assert.deepEqual(files, [
    'packages/shared/src/lib/boolean.ts',
    'packages/shared/src/lib/renamed.ts',
    'packages/shared/src/lib/edited.ts',
    'packages/shared/src/lib/copied.ts',
  ])
  assert.deepEqual(
    [...renameSources.entries()],
    [
      ['packages/shared/src/lib/renamed.ts', 'packages/shared/src/lib/old.ts'],
      ['packages/shared/src/lib/edited.ts', 'packages/shared/src/lib/old-edited.ts'],
      ['packages/shared/src/lib/copied.ts', 'packages/shared/src/lib/src.ts'],
    ],
  )
})

test('CLI skips out-of-scope large diffs and handles literal [id] bracket paths in a real git repo', () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'stryker-pathspec-'))
  const runGit = (args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8', timeout: 10_000 })

  try {
    runGit(['init', '--quiet'])
    runGit(['config', 'user.name', 'Scope test'])
    runGit(['config', 'user.email', 'scope@example.test'])
    runGit(['config', 'commit.gpgsign', 'false'])

    const dynamicDir = path.join(repository, 'packages/shared/src/modules/auth/backend/roles/[id]/edit')
    fs.mkdirSync(dynamicDir, { recursive: true })
    fs.writeFileSync(path.join(dynamicDir, 'page.meta.ts'), 'export const title = "v1"\n')
    fs.writeFileSync(path.join(repository, 'README.md'), 'init\n')
    runGit(['add', '.'])
    runGit(['commit', '--quiet', '-m', 'base'])
    const baseSha = runGit(['rev-parse', 'HEAD']).trim()

    // Commit 1: >1 MiB out-of-scope change only — should return empty matrix without diffing it.
    const hugeOutOfScope = 'out-of-scope documentation line for pathspec regression\n'.repeat(30_000)
    assert.ok(Buffer.byteLength(hugeOutOfScope) > 1024 * 1024)
    fs.writeFileSync(path.join(repository, 'README.md'), hugeOutOfScope)
    runGit(['add', '.'])
    runGit(['commit', '--quiet', '-m', 'huge docs change'])

    const emptyOutput = execFileSync(process.execPath, [scopeScript, '--base', baseSha], {
      cwd: repository,
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.deepEqual(JSON.parse(emptyOutput), { include: [] })

    // Commit 2: add an in-scope edit in a Next.js [id] path alongside the >1 MiB out-of-scope diff.
    fs.writeFileSync(
      path.join(dynamicDir, 'page.meta.ts'),
      'export const title = "v2"\nexport const order = 1\n',
    )
    runGit(['add', '.'])
    runGit(['commit', '--quiet', '-m', 'edit dynamic route meta'])

    const scopedOutput = execFileSync(process.execPath, [scopeScript, '--base', baseSha], {
      cwd: repository,
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.deepEqual(JSON.parse(scopedOutput), {
      include: [
        {
          package: 'shared',
          mutate: 'src/modules/auth/backend/roles/[id]/edit/page.meta.ts:1-2',
        },
      ],
    })
  } finally {
    fs.rmSync(repository, { recursive: true, force: true })
  }
})

test('CLI preserves Git rename detection under pathspec narrowing for pure renames and edited renames', () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'stryker-rename-'))
  const runGit = (args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8', timeout: 10_000 })

  try {
    runGit(['init', '--quiet'])
    runGit(['config', 'user.name', 'Scope test'])
    runGit(['config', 'user.email', 'scope@example.test'])
    runGit(['config', 'commit.gpgsign', 'false'])

    const libDir = path.join(repository, 'packages/shared/src/lib')
    fs.mkdirSync(libDir, { recursive: true })
    fs.writeFileSync(
      path.join(libDir, 'pure-old.ts'),
      'export const a = 1\nexport const b = 2\nexport const c = 3\n',
    )
    fs.writeFileSync(
      path.join(libDir, 'edit-old.ts'),
      'export const x = 1\nexport const y = 2\nexport const z = 3\nexport const w = 4\nexport const v = 5\n',
    )
    runGit(['add', '.'])
    runGit(['commit', '--quiet', '-m', 'base'])
    const baseSha = runGit(['rev-parse', 'HEAD']).trim()

    // Pure rename: zero added lines, so nothing should be mutated.
    runGit(['mv', 'packages/shared/src/lib/pure-old.ts', 'packages/shared/src/lib/pure-new.ts'])
    runGit(['commit', '--quiet', '-m', 'pure rename'])

    const pureRenameOutput = execFileSync(process.execPath, [scopeScript, '--base', baseSha], {
      cwd: repository,
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.deepEqual(JSON.parse(pureRenameOutput), { include: [] })

    // Rename with single-line edit: only the edited line should be mutated, not the whole file.
    runGit(['mv', 'packages/shared/src/lib/edit-old.ts', 'packages/shared/src/lib/edit-new.ts'])
    fs.writeFileSync(
      path.join(libDir, 'edit-new.ts'),
      'export const x = 1\nexport const y = 2\nexport const z = 99\nexport const w = 4\nexport const v = 5\n',
    )
    runGit(['add', '.'])
    runGit(['commit', '--quiet', '-m', 'rename with edit'])

    const editedRenameOutput = execFileSync(process.execPath, [scopeScript, '--base', baseSha], {
      cwd: repository,
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.deepEqual(JSON.parse(editedRenameOutput), {
      include: [
        {
          package: 'shared',
          mutate: 'src/lib/edit-new.ts:3-3',
        },
      ],
    })
  } finally {
    fs.rmSync(repository, { recursive: true, force: true })
  }
})
