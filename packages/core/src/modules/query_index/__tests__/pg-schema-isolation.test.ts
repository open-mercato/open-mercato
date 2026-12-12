import fs from 'node:fs'
import path from 'node:path'

const REPO_ROOT = path.resolve(__dirname, '../../../../../..')
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages')

function collectPgTestFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.next') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectPgTestFiles(full))
    } else if (entry.isFile() && /\.pg(?:\.integration)?\.test\.ts$/.test(entry.name)) {
      results.push(full)
    }
  }
  return results
}

const PROTECTED_TABLES = [
  'entity_indexes',
  'entity_index_jobs',
  'entity_index_coverage',
  'search_tokens',
  'search_tokens_v2',
  'search_tokens_legacy',
  'search_token_entity_types',
  'search_token_fields',
  'search_token_backfill_state',
  'custom_field_values',
  'custom_field_defs',
  'custom_entities',
  'custom_entities_storage',
  'todos',
  'vector_search',
  'vector_search_migrations',
]

const DROP_TABLE_PATTERN = /\bdrop\s+table\b[^;`]+/gi
const PROTECTED_TABLE_PATTERN = new RegExp(`\\b(?:${PROTECTED_TABLES.join('|')})\\b`, 'i')
const EPHEMERAL_SCHEMA_PATTERN = /\bcreate\s+schema\b/i
const SCHEMA_QUALIFIED_IDENTIFIER = /\$\{sql\.id\(\s*[a-zA-Z0-9_]+!?,\s*['"][a-zA-Z0-9_]+['"]\s*\)\}/g

function findUnsafeDrops(content: string): RegExpMatchArray[] {
  const hasSchemaIsolation = EPHEMERAL_SCHEMA_PATTERN.test(content)
  return Array.from(content.matchAll(DROP_TABLE_PATTERN)).filter(([statement]) => {
    const tableList = hasSchemaIsolation ? statement.replace(SCHEMA_QUALIFIED_IDENTIFIER, '') : statement
    return PROTECTED_TABLE_PATTERN.test(tableList)
  })
}

describe('PostgreSQL integration test schema isolation (#12038)', () => {
  it('detects unqualified protected tables across lines and in mixed table lists', () => {
    const content = [
      'create schema temporary_test;',
      'drop table if exists',
      "  ${sql.id(schemaName, 'entity_indexes')},",
      '  search_tokens;',
      "drop table ${sql.id(schemaName, 'search_tokens')};",
    ].join('\n')

    expect(findUnsafeDrops(content)).toHaveLength(1)
  })

  it('never drops production-named tables without isolating the suite in an ephemeral schema', () => {
    const files = collectPgTestFiles(PACKAGES_DIR)
    expect(files.length).toBeGreaterThan(0)

    const violations: string[] = []
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8')
      for (const match of findUnsafeDrops(content)) {
        const lineNumber = content.slice(0, match.index).split('\n').length
        violations.push(`${path.relative(REPO_ROOT, file)}:${lineNumber}: ${match[0].trim()}`)
      }
    }

    expect(violations).toEqual([])
  })
})
