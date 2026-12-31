#!/usr/bin/env node
/**
 * Strict CI check ensuring every tenant-scoped encryption rule declared in
 * `packages/<pkg>/src/modules/<module>/encryption.ts` is covered by at least one
 * migration backfill (`buildEncryptionMapBackfillSql` or `encryption_maps`).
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

function mentionsLiteral(source, value) {
  return source.includes(`'${value}'`) || source.includes(`"${value}"`) || source.includes(`\`${value}\``)
}

function isBackfilledByMigration(migrationSources, entityId, field) {
  return migrationSources.some(
    (source) =>
      (source.includes('encryption_maps') || source.includes('buildEncryptionMapBackfillSql')) &&
      mentionsLiteral(source, entityId) &&
      mentionsLiteral(source, field),
  )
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
  (p) => p.endsWith(`${path.sep}encryption.ts`) && p.includes(`${path.sep}src${path.sep}modules${path.sep}`) && !p.includes(`${path.sep}create-app${path.sep}template${path.sep}`),
)
const migrationFiles = walk(
  packagesDir,
  (p) => p.includes(`${path.sep}migrations${path.sep}`) && p.endsWith('.ts') && !p.endsWith('.test.ts'),
)
const migrationSources = migrationFiles.map((filePath) => fs.readFileSync(filePath, 'utf8'))

const missing = []
for (const encFile of encryptionFiles) {
  for (const map of extractDeclaredMaps(encFile)) {
    const uncovered = map.fields.filter((field) => !isBackfilledByMigration(migrationSources, map.entityId, field))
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
