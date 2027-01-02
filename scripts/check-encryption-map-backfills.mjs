#!/usr/bin/env node
/**
 * Strict CI check ensuring every tenant-scoped encryption rule declared in
 * `packages/<pkg>/src/modules/<module>/encryption.ts` is covered by at least one
 * migration backfill (`buildEncryptionMapBackfillSql` or `encryption_maps`) for
 * that exact `(entityId, field)` pair.
 *
 * Exits non-zero when any declared `(entityId, field)` lacks a migration backfill.
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()

function walk(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.next') continue
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(fullPath, predicate, out)
    } else if (predicate(fullPath)) {
      out.push(fullPath)
    }
  }
  return out
}

function extractEntityFieldBlocks(source, filePath) {
  const coverage = new Map()
  const addField = (entityId, field) => {
    let set = coverage.get(entityId)
    if (!set) {
      set = new Set()
      coverage.set(entityId, set)
    }
    set.add(field)
  }

  // Pattern 1: structured `{ entityId: '...', fields: [ { field: '...' }, ... ] }`
  const structuredPattern = /entityId:\s*['"]([^'"]+)['"]([\s\S]*?)fields:\s*\[([\s\S]*?)\]/g
  let match
  while ((match = structuredPattern.exec(source)) !== null) {
    const entityId = match[1]
    const fieldsBlock = match[3]
    const fieldPattern = /field:\s*['"]([^'"]+)['"]/g
    let fieldMatch
    while ((fieldMatch = fieldPattern.exec(fieldsBlock)) !== null) {
      addField(entityId, fieldMatch[1])
    }
  }

  // Pattern 2: inline SQL statements binding `'entityId'` directly with a `'[{"field":...}]'::jsonb` literal
  const sqlTuplePattern = /['"]([a-z0-9_]+:[a-z0-9_]+)['"][^;]*?'(\[[^\]]*"field"[^\]]*\])'::jsonb/g
  let sqlMatch
  while ((sqlMatch = sqlTuplePattern.exec(source)) !== null) {
    const entityId = sqlMatch[1]
    const jsonLiteral = sqlMatch[2]
    const jsonFieldPattern = /"field"\s*:\s*"([^"]+)"/g
    let fieldMatch
    while ((fieldMatch = jsonFieldPattern.exec(jsonLiteral)) !== null) {
      addField(entityId, fieldMatch[1])
    }
  }

  // Pattern 3: migrations importing `defaultEncryptionMaps` from sibling `../encryption`
  if (
    filePath &&
    source.includes('defaultEncryptionMaps') &&
    source.includes('buildEncryptionMapBackfillSql') &&
    /from\s+['"]\.\.\/encryption['"]/.test(source)
  ) {
    const siblingEnc = path.resolve(path.dirname(filePath), '..', 'encryption.ts')
    if (fs.existsSync(siblingEnc)) {
      const siblingMaps = extractDeclaredMaps(siblingEnc)
      for (const map of siblingMaps) {
        if (source.includes(`'${map.entityId}'`) || source.includes(`"${map.entityId}"`)) {
          for (const field of map.fields) addField(map.entityId, field)
        }
      }
    }
  }

  return coverage
}

function extractDeclaredMaps(filePath) {
  const source = fs.readFileSync(filePath, 'utf8')
  const maps = []
  const blockPattern = /entityId:\s*['"]([^'"]+)['"]([\s\S]*?)fields:\s*\[([\s\S]*?)\]/g
  let match
  while ((match = blockPattern.exec(source)) !== null) {
    const entityId = match[1]
    const between = match[2]
    const fieldsBlock = match[3]
    if (/keyScope:\s*['"]system['"]/.test(between)) continue
    const fields = []
    const fieldPattern = /field:\s*['"]([^'"]+)['"]/g
    let fieldMatch
    while ((fieldMatch = fieldPattern.exec(fieldsBlock)) !== null) {
      fields.push(fieldMatch[1])
    }
    if (fields.length > 0) {
      maps.push({ filePath: path.relative(ROOT, filePath), entityId, fields })
    }
  }
  return maps
}

const packagesDir = path.join(ROOT, 'packages')
const encryptionFiles = walk(
  packagesDir,
  (p) =>
    p.endsWith(`${path.sep}encryption.ts`) &&
    p.includes(`${path.sep}src${path.sep}modules${path.sep}`) &&
    !p.includes(`${path.sep}create-app${path.sep}template${path.sep}`),
)
const migrationFiles = walk(
  packagesDir,
  (p) => p.includes(`${path.sep}migrations${path.sep}`) && p.endsWith('.ts') && !p.endsWith('.test.ts'),
)

const coveredByEntity = new Map()
for (const filePath of migrationFiles) {
  const source = fs.readFileSync(filePath, 'utf8')
  if (!source.includes('encryption_maps') && !source.includes('buildEncryptionMapBackfillSql')) continue
  const fileCoverage = extractEntityFieldBlocks(source, filePath)
  for (const [entityId, fields] of fileCoverage.entries()) {
    let set = coveredByEntity.get(entityId)
    if (!set) {
      set = new Set()
      coveredByEntity.set(entityId, set)
    }
    for (const field of fields) set.add(field)
  }
}

const missing = []
for (const encFile of encryptionFiles) {
  for (const map of extractDeclaredMaps(encFile)) {
    const coveredFields = coveredByEntity.get(map.entityId) ?? new Set()
    const uncovered = map.fields.filter((field) => !coveredFields.has(field))
    if (uncovered.length > 0) {
      missing.push({ ...map, uncovered })
    }
  }
}

if (missing.length > 0) {
  console.error('❌ Declared encryption maps missing migration backfills:')
  for (const entry of missing) {
    console.error(`  - ${entry.entityId} (${entry.filePath}): ${entry.uncovered.join(', ')}`)
  }
  console.error(
    '\nAdd a migration calling `buildEncryptionMapBackfillSql` from `@open-mercato/shared/lib/encryption/migration-backfill` so existing tenants receive the new encryption rules.',
  )
  process.exit(1)
}

console.log(`✅ All declared tenant encryption maps across ${encryptionFiles.length} module files are covered by migrations.`)
