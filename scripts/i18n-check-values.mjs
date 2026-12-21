/**
 * i18n Value-Coverage Checker
 *
 * `yarn i18n:check-sync` validates **key parity** across locales. This script
 * complements it by looking at **values**: how many entries in every non-English
 * locale file are still identical to English after trimming, i.e. almost
 * certainly untranslated.
 *
 * Reports per-locale totals plus a per-module breakdown sorted by impact.
 * A coarse heuristic skips entries that are *legitimately* identical (acronyms,
 * proper nouns, numeric-only, URLs, placeholder-only strings).
 *
 * Optional repo-wide allowlist: `scripts/i18n-values-allowlist.json` with the
 * shape `{ "keys": ["module.brand.name", ...] }`. Allowlisted keys are skipped
 * in the "significant identical" count. Use `values` for exact, shared technical
 * literals keyed by translation key. For locale-specific equivalents use
 * `{ "locales": { "pl": { "module.key": "Exact English text" } } }`.
 *
 * Compared locales follow the same scopes as `i18n-check-sync.ts`: modules
 * outside `apps/` use the platform set from `packages/shared/src/lib/i18n/config.ts`,
 * and modules inside `apps/<app>/` use the locale files in `apps/<app>/src/i18n/`.
 *
 * Usage:
 *   node scripts/i18n-check-values.mjs                 # report
 *   node scripts/i18n-check-values.mjs --json          # machine output
 *   node scripts/i18n-check-values.mjs --locale pl     # narrow to one locale
 *   node scripts/i18n-check-values.mjs --module customers
 *
 *   --baseline checks all debt against scripts/i18n-baseline.json.
 *   --update-baseline removes resolved entries. CI also checks the base revision.
 */

import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { globSync } from 'glob'
import { compareLocale, flattenDictionary } from './i18n-values-scanner.mjs'
import { createTargetLocaleResolver } from './lib/i18n-locale-set.mjs'

const __filename_ = typeof __filename !== 'undefined' ? __filename : fileURLToPath(import.meta.url)
const ROOT = process.argv.includes('--print-baseline') && process.env.OM_I18N_SNAPSHOT_ROOT
  ? process.env.OM_I18N_SNAPSHOT_ROOT
  : path.resolve(path.dirname(__filename_), '..')

const REFERENCE_LOCALE = 'en'
const ALLOWLIST_PATH = path.join(ROOT, 'scripts', 'i18n-values-allowlist.json')

const red = (s) => `\x1b[31m${s}\x1b[0m`
const yellow = (s) => `\x1b[33m${s}\x1b[0m`
const green = (s) => `\x1b[32m${s}\x1b[0m`
const dim = (s) => `\x1b[2m${s}\x1b[0m`
const cyan = (s) => `\x1b[36m${s}\x1b[0m`

function compareKeys(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function parseArgs(argv) {
  const opts = { json: false, localesFilter: null, moduleFilter: null, samples: 0, baseRefs: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--print-baseline') opts.printBaseline = true
    else if (arg === '--baseline') opts.baseline = true
    else if (arg === '--update-baseline') opts.update = true
    else if (arg === '--base-ref' && argv[i + 1]) opts.baseRefs.push(argv[++i])
    else if (arg === '--json') opts.json = true
    else if (arg === '--locale' && argv[i + 1]) {
      opts.localesFilter = argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean)
      i++
    } else if (arg === '--module' && argv[i + 1]) {
      opts.moduleFilter = argv[i + 1]
      i++
    } else if (arg === '--samples' && argv[i + 1]) {
      const n = Number(argv[i + 1])
      if (Number.isFinite(n) && n >= 0) opts.samples = n
      i++
    }
  }
  if ((opts.baseline || opts.update) && (opts.localesFilter || opts.moduleFilter)) {
    throw new Error('Baseline checks require all modules and locales')
  }
  return opts
}

function deriveModuleName(enJsonPath) {
  const rel = path.relative(ROOT, path.dirname(path.dirname(enJsonPath))).split(path.sep).join('/')
  return rel
    .replace(/^packages\/core\/src\/modules\//, '')
    .replace(/^packages\/([^/]+)\/src\/modules\//, '$1/')
    .replace(/^apps\/mercato\/src\/modules\//, 'app/')
    .replace(/^apps\/mercato\/src$/, 'app')
}

function loadAllowlist() {
  if (!fs.existsSync(ALLOWLIST_PATH)) return { keys: new Set(), values: {}, locales: {} }
  const raw = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'))
  return { keys: new Set(raw.keys ?? []), values: raw.values ?? {}, locales: raw.locales ?? {} }
}

function loadJsonFlat(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
    return flattenDictionary(raw)
  } catch (err) {
    throw new Error(`[i18n-values] failed to read ${path.relative(ROOT, filePath)}`, { cause: err })
  }
}

function formatPercent(num, denom) {
  if (denom === 0) return '—'
  const pct = (num / denom) * 100
  return `${pct.toFixed(1)}%`
}

const baselineFile = 'scripts/i18n-baseline.json'

function collectBudget(perLocale) {
  const current = {}
  for (const [locale, { perModule }] of perLocale) {
    for (const entry of perModule) {
      if (entry.missing) throw new Error(`Missing ${entry.missing} translations in ${locale}/${entry.module}`)
      const identical = entry.identicalKeys.sort(compareKeys)
      const short = entry.shortKeys.sort(compareKeys)
      const empty = entry.emptyKeys.sort(compareKeys)
      if (!identical.length && !short.length && !empty.length) continue
      current[locale] ??= {}
      current[locale][entry.module] = { count: identical.length + short.length, identical, short, empty }
    }
  }

  return current
}

// During the initial rollout (or the upgrade from the advisory short-word
// heuristic), establish the new category from the base dictionaries themselves.
function historicalBudget(ref) {
  const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-i18n-base-'))
  try {
    const tar = path.join(snapshot, 'base.tar')
    execFileSync('git', ['archive', '--format=tar', '-o', tar, ref, '--', ':(glob)**/i18n/*.json',
      ':(exclude,glob)**/create-app/template/**', 'packages/shared/src/lib/i18n/config.ts',
      'packages/shared/src/lib/i18n/iso639.ts'])
    execFileSync('tar', ['-xf', tar, '-C', snapshot])
    return JSON.parse(execFileSync(process.execPath, [__filename_, '--print-baseline'], {
      env: { ...process.env, OM_I18N_SNAPSHOT_ROOT: snapshot }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    })).locales
  } finally {
    fs.rmSync(snapshot, { recursive: true, force: true })
  }
}

function checkBaseline(perLocale, opts) {
  const current = collectBudget(perLocale)
  const document = { version: 2, locales: current }
  if (opts.printBaseline) {
    process.stdout.write(JSON.stringify(document, null, 2) + '\n')
    return
  }
  const file = path.join(ROOT, baselineFile)
  const recorded = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (recorded.version !== 2) throw new Error('Invalid translation baseline version')
  const budgetGroups = [[recorded.locales]]
  const parentBudgets = []
  for (const baseRef of opts.baseRefs) {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
    const prior = git('ls-tree', baseRef, '--', baselineFile).trim()
      ? JSON.parse(git('show', `${baseRef}:${baselineFile}`))
      : null
    if (prior?.version === 2) parentBudgets.push(prior.locales)
    else {
      const historical = historicalBudget(baseRef)
      if (prior) {
        for (const [locale, modules] of Object.entries(historical)) {
          for (const [module, debt] of Object.entries(modules)) {
            debt.identical = prior[locale]?.[module]?.identical ?? []
            debt.empty = prior[locale]?.[module]?.empty ?? []
          }
        }
      }
      parentBudgets.push(historical)
    }
  }
  if (parentBudgets.length) budgetGroups.push(parentBudgets)
  for (const [locale, modules] of Object.entries(current)) {
    for (const [module, debt] of Object.entries(modules)) {
      const formerCoreModule = module.includes('/') && !modules[module.split('/').pop()]
        ? module.split('/').pop()
        : null
      for (const kind of ['identical', 'short', 'empty']) {
        for (const group of budgetGroups) {
          const allowed = new Set(group.flatMap((budget) => {
            const moduleBudget = budget[locale]?.[module] ?? (formerCoreModule ? budget[locale]?.[formerCoreModule] : undefined)
            return moduleBudget?.[kind] ?? []
          }))
          const added = debt[kind].filter((key) => !allowed.has(key))
          if (added.length) throw new Error(`New ${kind} translations in ${locale}/${module}: ${added.join(', ')}. For intentional exceptions, see scripts/i18n-values-allowlist.json.`)
        }
      }
    }
  }
  if (opts.update) fs.writeFileSync(file, JSON.stringify(document, null, 2) + '\n')
  else if (!isDeepStrictEqual(document, recorded)) {
    throw new Error('Translation debt fell or the baseline is stale. Run yarn i18n:check-values --update-baseline')
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const startedAt = Date.now()
  const allowlist = loadAllowlist()

  const enFiles = globSync('**/i18n/en.json', {
    cwd: ROOT,
    ignore: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/create-app/template/**'],
    absolute: true,
  }).sort(compareKeys)

  const localeResolver = createTargetLocaleResolver({ root: ROOT, referenceLocale: REFERENCE_LOCALE })
  const localesFilter = opts.localesFilter && opts.localesFilter.length > 0
    ? new Set(opts.localesFilter.filter((locale) => locale !== REFERENCE_LOCALE))
    : null
  const targetsFor = (enPath) => localeResolver
    .targetsFor(enPath)
    .filter((locale) => !localesFilter || localesFilter.has(locale))

  const scannedEnFiles = opts.moduleFilter
    ? enFiles.filter((enPath) => deriveModuleName(enPath).includes(opts.moduleFilter))
    : enFiles

  const locales = []
  for (const enPath of scannedEnFiles) {
    for (const locale of targetsFor(enPath)) {
      if (!locales.includes(locale)) locales.push(locale)
    }
  }

  const perLocale = new Map()
  for (const locale of locales) {
    perLocale.set(locale, {
      total: 0,
      identical: 0,
      identicalSignificant: 0,
      missing: 0,
      translated: 0,
      perModule: [],
    })
  }

  let modulesProcessed = 0

  for (const enPath of scannedEnFiles) {
    const moduleName = deriveModuleName(enPath)
    const enFlat = loadJsonFlat(enPath)
    modulesProcessed += 1
    const i18nDir = path.dirname(enPath)

    for (const locale of targetsFor(enPath)) {
      const localePath = path.join(i18nDir, `${locale}.json`)
      if (!fs.existsSync(localePath)) {
        const accum = perLocale.get(locale)
        accum.total += Object.keys(enFlat).length
        accum.missing += Object.keys(enFlat).length
        accum.perModule.push({
          module: moduleName,
          total: Object.keys(enFlat).length,
          identical: 0,
          identicalSignificant: 0,
          missing: Object.keys(enFlat).length,
          translated: 0,
          samples: [],
          identicalKeys: [],
          shortKeys: [],
          emptyKeys: [],
        })
        continue
      }
      const localeFlat = loadJsonFlat(localePath)

      const result = compareLocale(enFlat, localeFlat, {
        strict: Boolean(opts.baseline || opts.update || opts.printBaseline),
        allowlist: allowlist.keys,
        equivalents: { ...allowlist.values, ...allowlist.locales[locale] },
      })
      const accum = perLocale.get(locale)
      accum.total += result.total
      accum.identical += result.identical
      accum.identicalSignificant += result.identicalSignificant
      accum.missing += result.missing
      accum.translated += result.translated
      accum.perModule.push({ module: moduleName, ...result })
    }
  }

  const elapsedMs = Date.now() - startedAt

  if (opts.baseline || opts.update || opts.printBaseline) checkBaseline(perLocale, opts)
  if (opts.printBaseline) return

  if (opts.json) {
    const payload = {
      elapsedMs,
      modulesProcessed,
      locales: Array.from(perLocale.entries()).map(([locale, accum]) => ({
        locale,
        total: accum.total,
        identical: accum.identical,
        identicalSignificant: accum.identicalSignificant,
        missing: accum.missing,
        translated: accum.translated,
        perModule: accum.perModule,
      })),
    }
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
    process.exit(0)
  }

  console.log(`${cyan('[check]')} i18n value coverage — scanned ${modulesProcessed} modules in ${elapsedMs}ms`)
  console.log(dim(`Baseline locale: ${REFERENCE_LOCALE}. Compared: ${locales.join(', ')}.`))
  console.log(dim('"Identical" = identical after trimming to English; "significant" excludes acronyms/numbers/short tokens and allowlisted keys.'))
  console.log('')

  for (const [locale, accum] of perLocale.entries()) {
    const significantPct = formatPercent(accum.identicalSignificant, accum.total)
    const rawPct = formatPercent(accum.identical, accum.total)
    const color = accum.identicalSignificant / Math.max(accum.total, 1) > 0.05 ? red : accum.identicalSignificant > 0 ? yellow : green
    console.log(
      `${color(`[${locale}]`)} ${accum.total} keys • ${color(`${accum.identicalSignificant}`)} significant identical (${color(significantPct)}) • ${dim(`${accum.identical} raw (${rawPct})`)} • ${dim(`${accum.missing} missing`)}`,
    )

    const modules = accum.perModule
      .slice()
      .sort((a, b) => b.identicalSignificant - a.identicalSignificant)
      .filter((m) => m.identicalSignificant > 0)
      .slice(0, 12)
    for (const m of modules) {
      console.log(`  ${dim('-')} ${m.module}: ${m.identicalSignificant}/${m.total} (${formatPercent(m.identicalSignificant, m.total)})`)
      if (opts.samples > 0) {
        for (const sample of m.samples.slice(0, opts.samples)) {
          console.log(`      ${dim(sample.key)} = ${dim(JSON.stringify(sample.value))}`)
        }
      }
    }
  }

  console.log('')
  console.log(dim(opts.baseline || opts.update ? 'Translation baseline matches.' : 'Advisory report. Use --baseline to check for regressions.'))
  console.log(dim('Suppress a key globally: scripts/i18n-values-allowlist.json (see .ai/specs/2026-05-26-missing-translations-audit-and-remediation.md).'))
  process.exit(0)
}

main()
