import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

const repoRoot = resolve(__dirname, '../../../..')

const IGNORED_DIRS = new Set(['node_modules', '.git', '.next', '.docusaurus', 'build', 'coverage', 'dist', 'generated', 'external', 'out'])
const TEST_PATH_PATTERN = /(\.test\.|\.spec\.|__tests__|__integration__|__mocks__)/

// Intentional all-tenant maintenance emits explicitly authorized with `allowAllTenants: true`.
const ALLOWED_ALL_TENANT_SITES = new Set([
  'packages/cli/src/lib/db/migration-reindex.ts',
])

// Existing audited sites that spread a verified `{ tenantId, organizationId }` object variable.
// New emitters must pass explicit `tenantId` + `organizationId` or `organizationEventScope(...)`.
const VERIFIED_SCOPE_SPREAD_SITES = new Set([
  'packages/core/src/modules/auth/api/logout.ts',
  'packages/core/src/modules/customers/commands/deals.ts',
  'packages/core/src/modules/integrations/lib/crud-form-outbox.ts',
  'packages/core/src/modules/translations/subscribers/cleanup.ts',
])

function walkProductionSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkProductionSourceFiles(fullPath, out)
    } else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && !TEST_PATH_PATTERN.test(fullPath)) {
      out.push(fullPath)
    }
  }
  return out
}

function splitTopLevelArgs(inner: string): string[] {
  const args: string[] = []
  let start = 0
  let depth = 0
  let inStr: string | null = null
  let escaped = false
  let inLineComment = false
  let inBlockComment = false

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    const next = inner[i + 1]
    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 1
      }
      continue
    }
    if (inStr) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '(' || ch === '{' || ch === '[') {
      depth += 1
    } else if (ch === ')' || ch === '}' || ch === ']') {
      depth -= 1
    } else if (ch === ',' && depth === 0) {
      args.push(inner.slice(start, i).trim())
      start = i + 1
    }
  }

  const tail = inner.slice(start).trim()
  if (tail) args.push(tail)
  return args
}

type TopLevelObjectEntry =
  | { kind: 'prop'; key: string; value: string }
  | { kind: 'spread'; expr: string }

function stripLeadingComments(input: string): string {
  let s = input.trimStart()
  while (true) {
    if (s.startsWith('//')) {
      const nl = s.indexOf('\n')
      s = nl === -1 ? '' : s.slice(nl + 1).trimStart()
      continue
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/')
      s = end === -1 ? '' : s.slice(end + 2).trimStart()
      continue
    }
    return s
  }
}

function extractTopLevelObjectEntries(expr: string): TopLevelObjectEntry[] | null {
  let s = stripLeadingComments(expr).trim()
  while (s.startsWith('(') && s.endsWith(')')) {
    s = stripLeadingComments(s.slice(1, -1)).trim()
  }
  if (!s.startsWith('{')) return null

  let depth = 0
  let closeIdx = -1
  let inStr: string | null = null
  let escaped = false
  let inLineComment = false
  let inBlockComment = false
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    const next = s[i + 1]
    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 1
      }
      continue
    }
    if (inStr) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        closeIdx = i
        break
      }
    }
  }
  if (closeIdx === -1) return null

  const rawEntries = splitTopLevelArgs(s.slice(1, closeIdx))
  const entries: TopLevelObjectEntry[] = []
  for (const raw of rawEntries) {
    const cleaned = stripLeadingComments(raw).trim()
    if (!cleaned) continue
    if (cleaned.startsWith('...')) {
      entries.push({ kind: 'spread', expr: stripLeadingComments(cleaned.slice(3)).trim() })
      continue
    }
    const kvMatch = cleaned.match(/^(?:['"])?([A-Za-z_$][A-Za-z0-9_$]*)(?:['"])?\s*:\s*([\s\S]*)$/)
    if (kvMatch) {
      entries.push({
        kind: 'prop',
        key: kvMatch[1],
        value: stripLeadingComments(kvMatch[2]).trim(),
      })
      continue
    }
    const shorthandMatch = cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*\/\/.*|\s*\/\*[\s\S]*?\*\/)?$/)
    if (shorthandMatch) {
      entries.push({ kind: 'prop', key: shorthandMatch[1], value: shorthandMatch[1] })
    }
  }
  return entries
}

function findUnscopedPersistentEmitCalls(source: string, relPath: string): string[] {
  const violations: string[] = []
  const callRegex = /(?:\b(?:[A-Za-z0-9_$]*[Ee]mit[A-Za-z0-9_$]*)\s*\()/g
  let match: RegExpExecArray | null

  while ((match = callRegex.exec(source)) !== null) {
    const start = match.index
    const before = source.slice(Math.max(0, start - 35), start)
    if (/(?:function|const|let|var|type|interface|class)\s+$/.test(before)) continue
    if (/(?:async|public|private|protected)\s+$/.test(before) && !before.trim().endsWith('.')) continue

    const lineStart = source.lastIndexOf('\n', start) + 1
    const linePrefix = source.slice(lineStart, start).trim()
    if (linePrefix.startsWith('*') || linePrefix.startsWith('//')) continue

    let depth = 0
    let end = start + match[0].length - 1
    let inStr: string | null = null
    let escaped = false
    let inLineComment = false
    let inBlockComment = false
    for (; end < source.length; end += 1) {
      const ch = source[end]
      const next = source[end + 1]
      if (inLineComment) {
        if (ch === '\n') inLineComment = false
        continue
      }
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false
          end += 1
        }
        continue
      }
      if (inStr) {
        if (escaped) {
          escaped = false
          continue
        }
        if (ch === '\\') {
          escaped = true
          continue
        }
        if (ch === inStr) inStr = null
        continue
      }
      if (ch === '/' && next === '/') {
        inLineComment = true
        end += 1
        continue
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true
        end += 1
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        inStr = ch
        continue
      }
      if (ch === '(') depth += 1
      else if (ch === ')') {
        depth -= 1
        if (depth === 0) break
      }
    }

    const callExpr = source.slice(start, end + 1)
    if (!/persistent\s*:\s*true/.test(callExpr)) continue

    const inner = callExpr.slice(callExpr.indexOf('(') + 1, -1)
    const args = splitTopLevelArgs(inner)
    const optionsArg = args[args.length - 1] ?? ''
    const entries = extractTopLevelObjectEntries(optionsArg)
    if (!entries) continue

    // Ignore CrudSideEffects helper calls (`emitCrudSideEffects({ ..., identifiers: ..., events: ... })`).
    if (
      args.length === 1 &&
      entries.some((entry) => entry.kind === 'prop' && entry.key === 'events') &&
      entries.some((entry) => entry.kind === 'prop' && entry.key === 'identifiers')
    ) {
      continue
    }

    const hasPersistentTrue = entries.some(
      (entry) => entry.kind === 'prop' && entry.key === 'persistent' && /^true\b/.test(entry.value),
    )
    if (!hasPersistentTrue) continue

    const hasScopeHelper = entries.some(
      (entry) =>
        entry.kind === 'spread' &&
        /^(?:organizationEventScope|matchingOrganizationEventScope)\s*\(/.test(entry.expr),
    )
    const hasExplicitTenant = entries.some((entry) => entry.kind === 'prop' && entry.key === 'tenantId')
    const hasExplicitOrg = entries.some((entry) => entry.kind === 'prop' && entry.key === 'organizationId')
    const hasVerifiedScopeSpread =
      VERIFIED_SCOPE_SPREAD_SITES.has(relPath) &&
      entries.some((entry) => entry.kind === 'spread' && /^(?:scope|trustedScope)\b/.test(entry.expr))
    const isAllowedAllTenants =
      ALLOWED_ALL_TENANT_SITES.has(relPath) &&
      entries.some((entry) => entry.kind === 'prop' && entry.key === 'tenantId' && /^null\b/.test(entry.value)) &&
      entries.some((entry) => entry.kind === 'prop' && entry.key === 'allowAllTenants' && /^true\b/.test(entry.value))

    if (hasScopeHelper || (hasExplicitTenant && hasExplicitOrg) || hasVerifiedScopeSpread || isAllowedAllTenants) {
      continue
    }

    const line = source.slice(0, start).split('\n').length
    const callee = match[0].slice(0, -1).trim()
    violations.push(`${relPath}:${line} (${callee}) — ${optionsArg.replace(/\s+/g, ' ')}`)
  }

  return violations
}

describe('persistent event emit trusted scope coverage (#5087)', () => {
  it('flags missing, partial, nested-only, or comment-only scope and accepts explicit or helper-scoped persistent emits', () => {
    const sample = `
      await emitFooEvent('foo.bar.created', { tenantId: 't', organizationId: 'o' }, { persistent: true })
      await emitFooEvent('foo.bar.updated', { tenantId: 't' }, { persistent: true, tenantId: 't' })
      await emitFooEvent('foo.bar.spread', {}, { persistent: true, ...scope })
      await emitFooEvent('foo.bar.nested', {}, { persistent: true, enqueue: { jobId: \`\${tenantId}:\${organizationId}\` } })
      await emitFooEvent('foo.bar.comment', {}, { persistent: true /* tenantId organizationId */ })
      await emitFooEvent('foo.bar.good', {}, { persistent: true, tenantId: 't', organizationId: null })
      await emitFooEvent('foo.bar.shorthand', {}, { persistent: true, tenantId, organizationId })
      await emitFooEvent('foo.bar.helper', {}, { persistent: true, ...organizationEventScope(entity) })
    `
    const findings = findUnscopedPersistentEmitCalls(sample, 'packages/example/src/sample.ts')
    expect(findings).toHaveLength(5)
    expect(findings[0]).toContain(':2 (emitFooEvent)')
    expect(findings[1]).toContain(':3 (emitFooEvent)')
    expect(findings[2]).toContain(':4 (emitFooEvent)')
    expect(findings[3]).toContain(':5 (emitFooEvent)')
    expect(findings[4]).toContain(':6 (emitFooEvent)')
  })

  it('requires every production persistent emit call to declare explicit tenantId and organizationId scope in emit options', () => {
    const files = [
      ...walkProductionSourceFiles(join(repoRoot, 'packages')),
      ...walkProductionSourceFiles(join(repoRoot, 'apps')),
    ]

    const violations: string[] = []
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      if (!source.includes('persistent')) continue
      const relPath = relative(repoRoot, file).split(sep).join('/')
      violations.push(...findUnscopedPersistentEmitCalls(source, relPath))
    }

    expect(violations).toEqual([])
  })
})
