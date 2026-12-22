import fs from 'node:fs'
import path from 'node:path'

const REPO_ROOT = path.resolve(__dirname, '../../../..')

const PHYSICAL_TABLES = [
  'search_tokens',
  'search_tokens_v2',
  'search_tokens_legacy',
  'search_token_entity_types',
  'search_token_fields',
  'search_token_backfill_state',
]

// Matches actual Kysely/SQL operational table queries (selectFrom/deleteFrom/insertInto/updateTable/sql.table/from/join/into/table),
// including optional schema qualifiers (e.g. public.search_tokens), excluding plain comments, diagnostics, CLI copy, and TS types.
const SCHEMA_PREFIX = '(?:"?\\w+"?\\.)?'
const SQL_TABLE_REFERENCE_PATTERN = new RegExp(
  `(?:selectFrom|deleteFrom|insertInto|updateTable|sql\\.table)\\s*\\(\\s*['"\`]${SCHEMA_PREFIX}(?:${PHYSICAL_TABLES.join('|')})(?:\\s+as\\s+\\w+)?['"\`]`
  + `|\\b(?:from|join|into|update|truncate\\s+table|lock\\s+table|alter\\s+table|drop\\s+table)\\s+(?:if\\s+exists\\s+)?${SCHEMA_PREFIX}(?:"?)(?:${PHYSICAL_TABLES.join('|')})(?:"?)(?:\\b|$)`,
  'gi',
)

const ALLOWED_NON_PROVIDER_SQL_FILES = new Set([
  'packages/core/src/modules/query_index/lib/search-tokens-backfill.ts',
])

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo', '__tests__', '__integration__', 'migrations'])

function collectProductionSourceFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectProductionSourceFiles(full, out)
    } else if (
      entry.isFile()
      && /\.(?:ts|tsx|mjs|cjs|js)$/.test(entry.name)
      && !/\.(?:test|spec)\.(?:ts|tsx|mjs|cjs|js)$/.test(entry.name)
    ) {
      out.push(full)
    }
  }
  return out
}

function stripLineAndBlockComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

describe('Search-token provider SQL and client-bundle boundaries', () => {
  it('keeps all runtime search_tokens SQL inside @open-mercato/search-token-provider-postgres (plus cutover DDL)', () => {
    const violations: string[] = []
    const scanRoots = [
      path.join(REPO_ROOT, 'packages'),
      path.join(REPO_ROOT, 'apps', 'mercato', 'src'),
    ]

    for (const root of scanRoots) {
      if (!fs.existsSync(root)) continue
      const dirsToScan = root.endsWith('packages')
        ? fs.readdirSync(root, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && entry.name !== 'search-token-provider-postgres')
            .map((entry) => path.join(root, entry.name, 'src'))
        : [root]

      for (const srcDir of dirsToScan) {
        for (const file of collectProductionSourceFiles(srcDir)) {
          const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/')
          if (ALLOWED_NON_PROVIDER_SQL_FILES.has(rel)) continue
          const stripped = stripLineAndBlockComments(fs.readFileSync(file, 'utf8'))
          SQL_TABLE_REFERENCE_PATTERN.lastIndex = 0
          const match = SQL_TABLE_REFERENCE_PATTERN.exec(stripped)
          if (match) {
            violations.push(`${rel}: ${match[0].trim()}`)
          }
        }
      }
    }

    expect(violations).toEqual([])
  })

  it('detects schema-qualified table references and sql.table(...) calls in the SQL boundary pattern', () => {
    const samples = [
      'select * from public.search_tokens',
      'select * from "public"."search_tokens_v2"',
      "db.selectFrom('public.search_tokens')",
      "sql.table('search_tokens')",
      'sql.table("public.search_token_fields")',
    ]
    for (const sample of samples) {
      SQL_TABLE_REFERENCE_PATTERN.lastIndex = 0
      expect(SQL_TABLE_REFERENCE_PATTERN.test(sample)).toBe(true)
    }
  })

  it('keeps @open-mercato/shared/lib/search/config strictly browser-safe and shared/src/index.ts empty', () => {
    const configSource = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/shared/src/lib/search/config.ts'),
      'utf8',
    )
    expect(configSource).not.toMatch(/search-token-provider-postgres/)
    expect(configSource).not.toMatch(/from\s+['"]\.\/(?:tokenProvider|tokenLookup|availability|dictionary|storageMode|tokenKey)['"]/)
    expect(configSource).not.toMatch(/from\s+['"]kysely['"]/)

    const sharedIndex = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/shared/src/index.ts'),
      'utf8',
    ).trim()
    expect(sharedIndex).toBe('')
  })

  it('keeps @open-mercato/search-token-provider-postgres free of runtime Mercato back-edges and process.env reads', () => {
    const pkgDir = path.join(REPO_ROOT, 'packages/search-token-provider-postgres')
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      peerDependenciesMeta?: Record<string, { optional?: boolean }>
    }
    const runtimeDeps = Object.keys(pkgJson.dependencies ?? {})
    expect(runtimeDeps.filter((dep) => dep.startsWith('@open-mercato/'))).toEqual([])
    expect(runtimeDeps).toEqual([])
    expect(pkgJson.peerDependencies?.kysely).toBe('>=0.29.5 <1.0.0')
    expect(pkgJson.peerDependenciesMeta?.kysely?.optional).toBe(true)

    const files = collectProductionSourceFiles(path.join(pkgDir, 'src'))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const source = stripLineAndBlockComments(fs.readFileSync(file, 'utf8'))
      expect(source).not.toMatch(/(?:from|import|require)\s*\(?\s*['"]@open-mercato\//)
      expect(source).not.toMatch(/\bprocess\.env\b/)
      expect(source).not.toMatch(/(?:from|import|require)\s*\(?\s*['"](?:node:)?crypto['"]/)
    }
  })
})
