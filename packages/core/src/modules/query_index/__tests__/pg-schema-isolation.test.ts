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
  'custom_field_values',
  'custom_field_defs',
  'custom_entities',
  'custom_entities_storage',
  'todos',
  'vector_search',
  'vector_search_migrations',
]

const DROP_TABLE_PATTERN = new RegExp(
  String.raw`\bdrop\s+table\b[^;\n` + '`' + String.raw`]*\b(` + PROTECTED_TABLES.join('|') + String.raw`)\b`,
  'i',
)

const EPHEMERAL_SCHEMA_PATTERN = /\bcreate\s+schema\b/i

describe('PostgreSQL integration test schema isolation (#12038)', () => {
  it('never drops production-named tables without isolating the suite in an ephemeral schema', () => {
    const files = collectPgTestFiles(PACKAGES_DIR)
    expect(files.length).toBeGreaterThan(0)

    const violations: string[] = []
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8')
      const hasSchemaIsolation = EPHEMERAL_SCHEMA_PATTERN.test(content)
      const lines = content.split('\n')
      lines.forEach((line, index) => {
        if (!DROP_TABLE_PATTERN.test(line)) return
        // Even inside a schema-isolated suite, never drop a production table by unqualified name
        // unless it is explicitly qualified with an ephemeral schema identifier (e.g. sql.id(schemaName, ...)).
        const isSchemaQualified = /sql\.id\(\s*[a-zA-Z0-9_]+!?,\s*['"]/.test(line)
        if (!hasSchemaIsolation || !isSchemaQualified) {
          violations.push(`${path.relative(REPO_ROOT, file)}:${index + 1}: ${line.trim()}`)
        }
      })
    }

    expect(violations).toEqual([])
  })
})
