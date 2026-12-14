import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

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

const CONFIG_SOURCE = "export const locales: Locale[] = ['en', 'pl', 'es', 'de', 'ko']\nexport const defaultLocale: Locale = 'en'\n"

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-check-values-'))
  createdRoots.push(root)
  for (const script of ['i18n-check-values.mjs', 'i18n-values-scanner.mjs', path.join('lib', 'i18n-locale-set.mjs')]) {
    writeFile(root, path.join('scripts', script), fs.readFileSync(path.join(REPO_ROOT, 'scripts', script)))
  }
  fs.symlinkSync(NODE_MODULES, path.join(root, 'node_modules'), 'junction')
  writeFile(root, 'packages/shared/src/lib/i18n/config.ts', CONFIG_SOURCE)
  const isoTablePath = path.join('packages', 'shared', 'src', 'lib', 'i18n', 'iso639.ts')
  writeFile(root, isoTablePath, fs.readFileSync(path.join(REPO_ROOT, isoTablePath)))
  const platformDictionary = JSON.stringify({ 'auth.title': 'Sign in' })
  for (const locale of ['en', 'pl', 'es', 'de', 'ko']) {
    writeFile(root, `packages/core/src/modules/auth/i18n/${locale}.json`, platformDictionary)
  }
  const appDictionary = JSON.stringify({ 'records.title': 'Records' })
  writeFile(root, 'apps/mercato/src/i18n/en.json', appDictionary)
  writeFile(root, 'apps/mercato/src/i18n/xh.json', appDictionary)
  writeFile(root, 'apps/mercato/src/i18n/faq.json', JSON.stringify({ question: 'Answer' }))
  writeFile(root, 'apps/mercato/src/i18n/app.json', JSON.stringify({ name: 'Mercato' }))
  writeFile(root, 'apps/mercato/src/modules/records/i18n/en.json', appDictionary)
  writeFile(root, 'apps/mercato/src/modules/records/i18n/xh.json', appDictionary)
  return root
}

function runValuesChecker(root, args) {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'i18n-check-values.mjs'), '--json', ...args], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  return {
    modulesProcessed: report.modulesProcessed,
    locales: report.locales.map((entry) => entry.locale),
    modulesByLocale: Object.fromEntries(report.locales.map((entry) => [entry.locale, entry.perModule.length])),
  }
}

test('--module on a platform module reports only platform locales, not an app-only locale', () => {
  const root = makeFixtureRepo()
  const report = runValuesChecker(root, ['--module', 'auth'])
  assert.equal(report.modulesProcessed, 1)
  assert.deepEqual(report.locales, ['pl', 'es', 'de', 'ko'])
})

test('--module on an app module reports only that app\'s locales', () => {
  const root = makeFixtureRepo()
  const report = runValuesChecker(root, ['--module', 'records'])
  assert.equal(report.modulesProcessed, 1)
  assert.deepEqual(report.locales, ['xh'])
})

test('without --module the report covers both scopes, each locale only for its own modules', () => {
  const root = makeFixtureRepo()
  const report = runValuesChecker(root, [])
  assert.equal(report.modulesProcessed, 3)
  assert.deepEqual([...report.locales].sort(), ['de', 'es', 'ko', 'pl', 'xh'])
  assert.equal(report.modulesByLocale.xh, 2)
  assert.equal(report.modulesByLocale.pl, 1)
})

function baselineCli(root, ...args) {
  return spawnSync(process.execPath, ['scripts/i18n-check-values.mjs', ...args], { cwd: root, encoding: 'utf8' })
}

function ratchetFixture() {
  const root = makeFixtureRepo()
  const report = baselineCli(root, '--print-baseline')
  assert.equal(report.status, 0, report.stderr)
  writeFile(root, 'scripts/i18n-baseline.json', report.stdout)
  return root
}

const plDictionary = 'packages/core/src/modules/auth/i18n/pl.json'

test('checks committed debt, requires lowering on improvement, and refuses to trade or create debt', () => {
  const root = ratchetFixture()
  assert.equal(baselineCli(root, '--baseline').status, 0)
  writeFile(root, plDictionary, '{}')
  assert.match(baselineCli(root, '--baseline').stderr, /Missing 1 translations in pl\/auth/)
  writeFile(root, plDictionary, JSON.stringify({ 'auth.title': '  ' }))
  assert.match(baselineCli(root, '--baseline').stderr, /New empty translations in pl\/auth: auth.title/)
  // All four dictionaries remain complete, with the same number of identical keys.
  for (const locale of ['en', 'pl', 'es', 'de', 'ko']) {
    writeFile(root, plDictionary.replace('/pl.json', `/${locale}.json`), JSON.stringify({
      'auth.title': locale === 'pl' ? 'Zaloguj się' : 'Sign in',
      'auth.other': ['en', 'pl'].includes(locale) ? 'New button' : 'Autre',
    }))
  }
  assert.match(baselineCli(root, '--update-baseline').stderr, /New identical translations in pl\/auth: auth.other/)
  writeFile(root, plDictionary, JSON.stringify({ 'auth.title': 'Zaloguj się', 'auth.other': 'Nowy przycisk' }))
  assert.match(baselineCli(root, '--baseline').stderr, /baseline is stale/)
  assert.equal(baselineCli(root, '--update-baseline').status, 0)
  assert.equal(baselineCli(root, '--baseline').status, 0)
})

test('CI catches an increased committed baseline against the Git base revision', () => {
  const root = ratchetFixture()
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  git('init', '-q')
  const file = 'scripts/i18n-baseline.json'
  const inflated = fs.readFileSync(path.join(root, file), 'utf8')
  writeFile(root, file, JSON.stringify({ version: 2, locales: {} }))
  git('add', file)
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'base')
  writeFile(root, file, inflated)
  assert.match(baselineCli(root, '--baseline', '--base-ref', 'HEAD').stderr, /New identical translations/)
})

test('first rollout and legacy baseline upgrades consult released short-word translations', () => {
  const root = ratchetFixture()
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  git('init', '-q')
  git('add', 'packages', 'apps')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'without baseline')
  const old = JSON.parse(fs.readFileSync(path.join(root, 'scripts/i18n-baseline.json'), 'utf8')).locales
  writeFile(root, 'scripts/i18n-baseline.json', JSON.stringify(old))
  git('add', 'scripts/i18n-baseline.json')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'old baseline')
  for (const locale of ['en', 'pl', 'de', 'es', 'ko']) {
    writeFile(root, plDictionary.replace('/pl.json', `/${locale}.json`), JSON.stringify({
      'auth.title': 'Sign in', 'auth.action': ['en', 'pl'].includes(locale) ? 'Undo' : 'Translated',
    }))
  }
  const proposed = baselineCli(root, '--print-baseline')
  assert.equal(proposed.status, 0, proposed.stderr)
  writeFile(root, 'scripts/i18n-baseline.json', proposed.stdout)
  for (const base of ['HEAD', 'HEAD^']) {
    const check = baselineCli(root, '--baseline', '--base-ref', base)
    assert.notEqual(check.status, 0)
    assert.match(check.stderr, /New short translations in pl\/auth: auth.action/)
  }
})

test('a module moved out of core into a package keeps the base revision budget recorded under its bare id', () => {
  const root = ratchetFixture()
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  for (const locale of ['en', 'pl', 'es', 'de', 'ko']) {
    writeFile(root, `packages/core/src/modules/cart/i18n/${locale}.json`, JSON.stringify({
      'cart.title': locale === 'pl' ? 'Cart' : locale === 'en' ? 'Cart' : 'Panier',
    }))
  }
  const before = baselineCli(root, '--print-baseline')
  assert.equal(before.status, 0, before.stderr)
  assert.ok(JSON.parse(before.stdout).locales.pl.cart)
  writeFile(root, 'scripts/i18n-baseline.json', before.stdout)
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'cart in core')
  fs.mkdirSync(path.join(root, 'packages/cart/src/modules'), { recursive: true })
  fs.renameSync(path.join(root, 'packages/core/src/modules/cart'), path.join(root, 'packages/cart/src/modules/cart'))
  const after = baselineCli(root, '--print-baseline')
  assert.equal(after.status, 0, after.stderr)
  assert.ok(JSON.parse(after.stdout).locales.pl['cart/cart'])
  writeFile(root, 'scripts/i18n-baseline.json', after.stdout)
  const check = baselineCli(root, '--baseline', '--base-ref', 'HEAD')
  assert.equal(check.status, 0, check.stderr)
  writeFile(root, 'packages/cart/src/modules/cart/i18n/pl.json', JSON.stringify({ 'cart.title': 'Cart', 'cart.extra': 'Extra' }))
  writeFile(root, 'packages/cart/src/modules/cart/i18n/en.json', JSON.stringify({ 'cart.title': 'Cart', 'cart.extra': 'Extra' }))
  for (const locale of ['es', 'de', 'ko']) {
    writeFile(root, `packages/cart/src/modules/cart/i18n/${locale}.json`, JSON.stringify({ 'cart.title': 'Panier', 'cart.extra': 'Autre' }))
  }
  assert.match(baselineCli(root, '--update-baseline').stderr, /New identical translations in pl\/cart\/cart: cart.extra/)
})
