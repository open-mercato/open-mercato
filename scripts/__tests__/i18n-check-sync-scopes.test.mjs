import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const ISO_TABLE_PATH = path.join('packages', 'shared', 'src', 'lib', 'i18n', 'iso639.ts')

function resolveNodeModules(startDir) {
  let current = path.resolve(startDir)
  while (true) {
    const candidate = path.join(current, 'node_modules')
    if (fs.existsSync(candidate)) return candidate
    const parent = path.dirname(current)
    if (parent === current) throw new Error(`Could not locate node_modules from ${startDir}`)
    current = parent
  }
}

const NODE_MODULES = resolveNodeModules(REPO_ROOT)

const CONFIG_SOURCE = "export const locales: Locale[] = ['en', 'pl']\nexport const defaultLocale: Locale = 'en'\n"

const createdRoots = []

test.after(() => {
  for (const root of createdRoots) fs.rmSync(root, { recursive: true, force: true })
})

function writeFile(root, relativePath, contents) {
  const filePath = path.join(root, relativePath)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, contents)
}

function makeFixtureRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-check-sync-'))
  createdRoots.push(root)
  for (const script of ['i18n-check-sync.ts', path.join('lib', 'i18n-locale-set.mjs')]) {
    writeFile(root, path.join('scripts', script), fs.readFileSync(path.join(REPO_ROOT, 'scripts', script)))
  }
  fs.symlinkSync(NODE_MODULES, path.join(root, 'node_modules'), 'junction')
  writeFile(root, 'packages/shared/src/lib/i18n/config.ts', CONFIG_SOURCE)
  writeFile(root, ISO_TABLE_PATH, fs.readFileSync(path.join(REPO_ROOT, ISO_TABLE_PATH)))
  const dictionary = `${JSON.stringify({ 'records.title': 'Records' }, null, 2)}\n`
  writeFile(root, 'packages/core/src/modules/auth/i18n/en.json', dictionary)
  writeFile(root, 'packages/core/src/modules/auth/i18n/pl.json', dictionary)
  writeFile(root, 'apps/mercato/src/i18n/en.json', dictionary)
  writeFile(root, 'apps/mercato/src/i18n/xh.json', dictionary)
  writeFile(root, 'apps/mercato/src/i18n/faq.json', `${JSON.stringify({ question: 'Answer' }, null, 2)}\n`)
  writeFile(root, 'apps/mercato/src/i18n/app.json', `${JSON.stringify({ name: 'Mercato' }, null, 2)}\n`)
  writeFile(root, 'apps/mercato/src/modules/records/i18n/en.json', dictionary)
  writeFile(root, 'apps/mercato/src/modules/records/i18n/xh.json', dictionary)
  return root
}

function runSyncChecker(root) {
  const tsxCli = path.join(NODE_MODULES, 'tsx', 'dist', 'cli.mjs')
  return spawnSync(process.execPath, [tsxCli, path.join(root, 'scripts', 'i18n-check-sync.ts')], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  })
}

test('the sync checker leaves unrelated app JSON files out of the app locale set', () => {
  const root = makeFixtureRepo()
  const result = runSyncChecker(root)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /apps\/mercato: en, xh\b/)
  assert.doesNotMatch(result.stdout, /faq|\bapp\.json/)
  assert.equal(fs.existsSync(path.join(root, 'apps', 'mercato', 'src', 'modules', 'records', 'i18n', 'faq.json')), false)
})

test('the sync checker keeps checking an app variant locale such as ca-valencia', () => {
  const root = makeFixtureRepo()
  const dictionary = `${JSON.stringify({ 'records.title': 'Records' }, null, 2)}\n`
  writeFile(root, 'apps/mercato/src/i18n/ca-valencia.json', dictionary)
  const result = runSyncChecker(root)
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /apps\/mercato: en, ca-valencia, xh\b/)
  assert.match(result.stdout, /\[app\/records\] MISSING FILES: ca-valencia\.json/)
})

test('pre-commit checks staged translations independently of unstaged edits in either direction', () => {
  const root = makeFixtureRepo()
  for (const file of ['i18n-check-values.mjs', 'i18n-values-scanner.mjs', 'i18n-check-staged.mjs']) {
    writeFile(root, 'scripts/' + file, fs.readFileSync(path.join(REPO_ROOT, 'scripts', file)))
  }
  const budget = spawnSync(process.execPath, ['scripts/i18n-check-values.mjs', '--print-baseline'], { cwd: root })
  assert.equal(budget.status, 0, budget.stderr.toString())
  writeFile(root, 'scripts/i18n-baseline.json', budget.stdout)
  // Only the unrelated template stages need stand-ins for the fixture's missing template.
  writeFile(root, 'bin/yarn', '#!/bin/sh\n[ "$1" = template:sync:fix ]\n')
  fs.chmodSync(path.join(root, 'bin/yarn'), 0o755)
  for (const subdir of ['app', 'modules']) writeFile(root, `packages/create-app/template/src/${subdir}/fixture`, '')
  const hook = () => spawnSync('sh', [path.join(REPO_ROOT, '.husky/pre-commit')], {
    cwd: root, encoding: 'utf8', env: { ...process.env, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH },
  })
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  git('init', '-q')
  git('add', 'scripts', 'packages', 'apps')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'base')
  const en = 'packages/core/src/modules/auth/i18n/en.json'
  const pl = 'packages/core/src/modules/auth/i18n/pl.json'
  const format = (fields) => JSON.stringify(fields, null, 2) + '\n'
  writeFile(root, en, format({ 'records.new': 'Save', 'records.title': 'Records' }))
  git('add', en)
  const localized = format({ 'records.new': 'Zapisz', 'records.title': 'Records' })
  writeFile(root, pl, localized)
  const indexBefore = git('ls-files', '--stage')
  const missing = hook()
  assert.equal(missing.status, 1, missing.stdout + missing.stderr)
  assert.match(missing.stdout, /records\.new/)
  assert.equal(fs.readFileSync(path.join(root, pl), 'utf8'), localized)
  assert.equal(git('ls-files', '--stage'), indexBefore)

  writeFile(root, pl, format({ 'records.new': 'Save', 'records.title': 'Records' }))
  git('add', pl)
  writeFile(root, pl, localized)
  const untranslated = hook()
  assert.equal(untranslated.status, 1, untranslated.stdout + untranslated.stderr)
  assert.match(untranslated.stderr, /New short translations in pl\/auth: records\.new/)

  git('add', pl)
  writeFile(root, pl, '{}\n')
  const validIndex = git('ls-files', '--stage')
  const valid = hook()
  assert.equal(valid.status, 0, valid.stdout + valid.stderr)
  assert.doesNotMatch(valid.stderr, /MODULE_TYPELESS_PACKAGE_JSON/)
  assert.equal(fs.readFileSync(path.join(root, pl), 'utf8'), '{}\n')
  assert.equal(git('ls-files', '--stage'), validIndex)
})

test('i18n-check-staged resolves ancestor node_modules in a nested worktree', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-worktree-parent-'))
  createdRoots.push(parent)
  fs.symlinkSync(NODE_MODULES, path.join(parent, 'node_modules'), 'junction')
  const worktree = path.join(parent, 'nested', 'worktree')
  fs.mkdirSync(worktree, { recursive: true })
  for (const script of ['i18n-check-sync.ts', 'i18n-check-values.mjs', 'i18n-values-scanner.mjs', 'i18n-check-staged.mjs', path.join('lib', 'i18n-locale-set.mjs')]) {
    writeFile(worktree, path.join('scripts', script), fs.readFileSync(path.join(REPO_ROOT, 'scripts', script)))
  }
  writeFile(worktree, 'packages/shared/src/lib/i18n/config.ts', CONFIG_SOURCE)
  writeFile(worktree, ISO_TABLE_PATH, fs.readFileSync(path.join(REPO_ROOT, ISO_TABLE_PATH)))
  const baseDict = `${JSON.stringify({ 'records.title': 'Records' }, null, 2)}\n`
  writeFile(worktree, 'packages/core/src/modules/auth/i18n/en.json', baseDict)
  writeFile(worktree, 'packages/core/src/modules/auth/i18n/pl.json', baseDict)
  const budget = spawnSync(process.execPath, ['scripts/i18n-check-values.mjs', '--print-baseline'], { cwd: worktree })
  assert.equal(budget.status, 0, budget.stderr.toString())
  writeFile(worktree, 'scripts/i18n-baseline.json', budget.stdout)
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: worktree, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  git('init', '-q')
  git('add', 'scripts', 'packages')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'base')
  writeFile(worktree, 'packages/core/src/modules/auth/i18n/en.json', `${JSON.stringify({ 'records.new': 'Save', 'records.title': 'Records' }, null, 2)}\n`)
  writeFile(worktree, 'packages/core/src/modules/auth/i18n/pl.json', `${JSON.stringify({ 'records.new': 'Zapisz', 'records.title': 'Records' }, null, 2)}\n`)
  git('add', 'packages')
  assert.equal(fs.existsSync(path.join(worktree, 'node_modules')), false)
  const result = spawnSync(process.execPath, ['scripts/i18n-check-staged.mjs'], { cwd: worktree, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.doesNotMatch(result.stderr, /MODULE_TYPELESS_PACKAGE_JSON/)
})

test('a staged merge accepts either parent debt but rejects debt introduced by the merge', () => {
  const root = makeFixtureRepo()
  for (const file of ['i18n-check-values.mjs', 'i18n-values-scanner.mjs', 'i18n-check-staged.mjs']) {
    writeFile(root, 'scripts/' + file, fs.readFileSync(path.join(REPO_ROOT, 'scripts', file)))
  }
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const en = 'packages/core/src/modules/auth/i18n/en.json'
  const pl = 'packages/core/src/modules/auth/i18n/pl.json'
  const stage = (keys) => {
    for (const file of [en, pl]) writeFile(root, file, JSON.stringify(Object.fromEntries(Object.entries(keys).sort(([left], [right]) => left.localeCompare(right)))))
    const budget = spawnSync(process.execPath, ['scripts/i18n-check-values.mjs', '--print-baseline'], { cwd: root })
    assert.equal(budget.status, 0, budget.stderr.toString())
    writeFile(root, 'scripts/i18n-baseline.json', budget.stdout)
    git('add', 'scripts', 'packages', 'apps')
  }
  const commit = (message) => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message)
  const check = () => spawnSync(process.execPath, ['scripts/i18n-check-staged.mjs'], { cwd: root, encoding: 'utf8' })
  git('init', '-q')
  const common = { 'records.title': 'Records' }
  stage(common)
  commit('base')
  const base = git('rev-parse', 'HEAD')
  git('checkout', '-qb', 'left')
  const left = { ...common, 'records.left': 'Existing left debt' }
  stage(left)
  commit('left debt')
  git('checkout', '-qb', 'right', base)
  const right = { ...common, 'records.right': 'Existing right debt' }
  stage(right)
  commit('right debt')
  const merge = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'merge', '--no-ff', '--no-commit', 'left'], { cwd: root })
  assert.equal(merge.status, 1, merge.stderr.toString())
  stage({ ...left, ...right })
  const valid = check()
  assert.equal(valid.status, 0, valid.stdout + valid.stderr)
  stage({ ...left, ...right, 'records.new': 'New merge debt' })
  const invalid = check()
  assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr)
  assert.match(invalid.stderr, /New identical translations in pl\/auth: records.new/)
})
