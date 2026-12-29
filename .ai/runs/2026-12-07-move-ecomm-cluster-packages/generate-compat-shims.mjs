#!/usr/bin/env node
// One-off generator for the deprecated `@open-mercato/core/modules/<id>/*` re-export shims
// created when the eCommerce cluster moved out of @open-mercato/core.
// Usage (from the repo root): node .ai/runs/2026-12-07-move-ecomm-cluster-packages/generate-compat-shims.mjs
//
// It covers every file the generic core wildcard exports reached before the move:
// - TypeScript sources, including migrations, get a re-export shim under src/compat/modules/<id>/.
// - Locale JSON (`i18n/<locale>.json`) and the migration snapshot (`migrations/.snapshot-open-mercato.json`)
//   get byte-identical copies under src/compat/locales/<id>/ and src/compat/migration-snapshots/<id>/,
//   which packages/core/package.json maps back to the old `./modules/<id>/i18n/*.json` and
//   `./modules/<id>/migrations/*.json` subpaths. The copies live outside any `i18n/` or
//   `src/modules/` directory so translation tooling, generators and the migration runner never see them.
// Tests (__tests__, __integration__, *.test.*, *.spec.*) are neither built nor published, so they get no bridge.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const require = createRequire(join(repoRoot, 'packages/core/package.json'))
const ts = require('typescript-js')

const MOVED_MODULES = [
  { moduleId: 'cart', folder: 'cart' },
  { moduleId: 'promotions', folder: 'promotions' },
  { moduleId: 'ecommerce', folder: 'ecommerce' },
  { moduleId: 'customer_groups', folder: 'customer-groups' },
  { moduleId: 'availability', folder: 'availability' },
  { moduleId: 'assisted_selling', folder: 'assisted-selling' },
]

const compatRoot = join(repoRoot, 'packages/core/src/compat')
const compatModulesRoot = join(compatRoot, 'modules')
const compatLocalesRoot = join(compatRoot, 'locales')
const compatSnapshotsRoot = join(compatRoot, 'migration-snapshots')
const manifestPath = join(compatRoot, 'moved-modules.manifest.json')
const SNAPSHOT_FILE = '.snapshot-open-mercato.json'

const EXCLUDED_DIRS = new Set(['__tests__', '__integration__', 'node_modules'])

function isShimCandidate(fileName) {
  if (!/\.(ts|tsx)$/.test(fileName)) return false
  if (fileName.endsWith('.d.ts')) return false
  if (/\.(test|spec)\.(ts|tsx)$/.test(fileName)) return false
  return true
}

function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir).sort()) {
    const abs = join(dir, entry)
    if (statSync(abs).isDirectory()) {
      if (EXCLUDED_DIRS.has(entry)) continue
      out.push(...walk(abs))
    } else if (isShimCandidate(entry)) {
      out.push(abs)
    }
  }
  return out
}

function hasModifier(node, kind) {
  return Array.isArray(node.modifiers) && node.modifiers.some((modifier) => modifier.kind === kind)
}

function analyze(absPath) {
  const text = readFileSync(absPath, 'utf8')
  const kind = absPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(absPath, text, ts.ScriptTarget.Latest, true, kind)
  const directives = []
  for (const statement of sourceFile.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break
    const value = statement.expression.text
    if (value === 'use client' || value === 'use server') directives.push(value)
  }
  let hasDefault = false
  let hasModuleSyntax = false
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) hasModuleSyntax = true
    if (ts.isExportAssignment(statement)) {
      hasModuleSyntax = true
      if (!statement.isExportEquals) hasDefault = true
      continue
    }
    if (ts.isExportDeclaration(statement)) {
      hasModuleSyntax = true
      const clause = statement.exportClause
      if (clause && ts.isNamedExports(clause)) {
        if (clause.elements.some((element) => element.name.text === 'default')) hasDefault = true
      }
      continue
    }
    if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      hasModuleSyntax = true
      if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) hasDefault = true
    }
  }
  return { directives, hasDefault, hasModuleSyntax }
}

function shimSource({ directives, hasDefault, newSpecifier }) {
  const lines = []
  for (const directive of directives) lines.push(`'${directive}'`)
  if (directives.length > 0) lines.push('')
  lines.push('/**')
  lines.push(` * @deprecated Import from \`${newSpecifier}\` instead.`)
  lines.push(' * earliest-removal=0.13.0')
  lines.push(' * Kept as a re-export for at least one minor release after the module moved out of @open-mercato/core.')
  lines.push(' */')
  lines.push(`export * from '${newSpecifier}'`)
  if (hasDefault) lines.push(`export { default } from '${newSpecifier}'`)
  return lines.join('\n') + '\n'
}

rmSync(compatModulesRoot, { recursive: true, force: true })
rmSync(compatLocalesRoot, { recursive: true, force: true })
rmSync(compatSnapshotsRoot, { recursive: true, force: true })

function jsonAssets(moduleRoot) {
  const assets = []
  const i18nDir = join(moduleRoot, 'i18n')
  if (existsSync(i18nDir)) {
    for (const entry of readdirSync(i18nDir).sort()) {
      if (entry.endsWith('.json')) assets.push({ relFromModule: `i18n/${entry}`, compatDir: 'locales', fileName: entry })
    }
  }
  if (existsSync(join(moduleRoot, 'migrations', SNAPSHOT_FILE))) {
    assets.push({ relFromModule: `migrations/${SNAPSHOT_FILE}`, compatDir: 'migration-snapshots', fileName: SNAPSHOT_FILE })
  }
  return assets
}

const manifest = []
const skipped = []
const counts = {}

for (const { moduleId, folder } of MOVED_MODULES) {
  const packageName = `@open-mercato/${folder}`
  const packageSrc = join(repoRoot, 'packages', folder, 'src')
  const moduleRoot = join(packageSrc, 'modules', moduleId)
  counts[moduleId] = 0
  for (const absPath of walk(moduleRoot)) {
    const relFromModule = relative(moduleRoot, absPath).split('\\').join('/')
    const subpath = relFromModule.replace(/\.(ts|tsx)$/, '')
    const analysis = analyze(absPath)
    if (!analysis.hasModuleSyntax) {
      skipped.push(`${moduleId}/${relFromModule}`)
      continue
    }
    const newSpecifier = `${packageName}/modules/${moduleId}/${subpath}`
    const oldSpecifier = `@open-mercato/core/modules/${moduleId}/${subpath}`
    const shimPath = join(compatModulesRoot, moduleId, relFromModule)
    mkdirSync(dirname(shimPath), { recursive: true })
    writeFileSync(shimPath, shimSource({ ...analysis, newSpecifier }))
    counts[moduleId] += 1
    const base = {
      kind: 'module',
      moduleId,
      package: packageName,
      newSpecifier,
      shimFile: `src/compat/modules/${moduleId}/${relFromModule}`,
      targetFile: `../${folder}/src/modules/${moduleId}/${relFromModule}`,
      hasDefault: analysis.hasDefault,
      useClient: analysis.directives.includes('use client'),
      useServer: analysis.directives.includes('use server'),
    }
    manifest.push({ oldSpecifier, ...base })
    if (subpath === 'index') {
      manifest.push({ oldSpecifier: `@open-mercato/core/modules/${moduleId}`, ...base })
    }
  }
  for (const { relFromModule, compatDir, fileName } of jsonAssets(moduleRoot)) {
    const copyPath = join(compatRoot, compatDir, moduleId, fileName)
    mkdirSync(dirname(copyPath), { recursive: true })
    copyFileSync(join(moduleRoot, relFromModule), copyPath)
    counts[moduleId] += 1
    manifest.push({
      kind: 'json',
      oldSpecifier: `@open-mercato/core/modules/${moduleId}/${relFromModule}`,
      moduleId,
      package: packageName,
      newSpecifier: `${packageName}/modules/${moduleId}/${relFromModule}`,
      shimFile: `src/compat/${compatDir}/${moduleId}/${fileName}`,
      targetFile: `../${folder}/src/modules/${moduleId}/${relFromModule}`,
      hasDefault: false,
      useClient: false,
      useServer: false,
    })
  }
}

manifest.sort((left, right) => left.oldSpecifier.localeCompare(right.oldSpecifier))
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')

console.log('shims per module:', counts)
console.log('manifest entries:', manifest.length)
if (skipped.length > 0) console.log('skipped (no module syntax):', skipped)
