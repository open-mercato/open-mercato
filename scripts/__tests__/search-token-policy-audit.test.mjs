/**
 * Repo-wide static CI guard for encrypted structured JSON fields in `search.ts` / `encryption.ts`.
 *
 * Runs unconditionally on every PR via `yarn test:scripts` (~0.15s) so edits to any package
 * (including `enterprise`, `webhooks`, `documents`, `checkout`, etc.) are audited even when
 * turbo's scoped Jest run skips `packages/core`.
 *
 * Contract:
 *   Every encrypted field whose name matches a structured JSON column convention
 *   (`*_snapshot`, `metadata`, `*_metadata`, `configuration`, `*_configuration`,
 *    `payload`, `*_payload`, `custom_values`, `*_custom_values`) on an entity declared
 *   in a module `search.ts` MUST have an explicit tokenization decision in that entity's
 *   `fieldPolicy`: either listed in `tokenExcluded` or configured in `jsonTokenPaths`
 *   (and never both).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')

const STRUCTURED_JSON_FIELD_PATTERNS = [
  /_snapshot$/i,
  /^metadata$/i,
  /_metadata$/i,
  /^configuration$/i,
  /_configuration$/i,
  /^payload$/i,
  /_payload$/i,
  /^custom_values$/i,
  /_custom_values$/i,
]

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  'generated',
  '.turbo',
  '__tests__',
  '__integration__',
  'perfSeed',
  'compat',
  'template',
])

function isStructuredJsonFieldName(fieldName) {
  const normalized = fieldName.trim().toLowerCase()
  return STRUCTURED_JSON_FIELD_PATTERNS.some((pattern) => pattern.test(normalized))
}

function toSnakeCase(value) {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/__/g, '_').toLowerCase()
}

function fieldVariants(fieldName) {
  const trimmed = fieldName.trim()
  const lower = trimmed.toLowerCase()
  const snake = toSnakeCase(trimmed)
  const camel = trimmed.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase()).toLowerCase()
  return new Set([lower, snake, camel])
}

function isModuleSearchFile(filePath) {
  const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, '/')
  if (!rel.endsWith('/search.ts')) return false
  if (rel === 'packages/shared/src/modules/search.ts') return false
  if (rel.startsWith('packages/cli/')) return false
  return /(?:^|\/)src\/modules\/[^/]+\/search\.ts$/.test(rel)
}

function isModuleEncryptionFile(filePath) {
  const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, '/')
  if (!rel.endsWith('/encryption.ts')) return false
  if (rel === 'packages/shared/src/modules/encryption.ts') return false
  return /(?:^|\/)src\/modules\/[^/]+\/encryption\.ts$/.test(rel)
}

/**
 * Strip JS/TS comments while preserving quoted strings so brace/bracket scanning
 * never trips over `{` / `}` inside comments or string literals.
 */
function stripComments(source) {
  let out = ''
  let i = 0
  let quote = null
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\' && i + 1 < source.length) {
        out += next
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * Given `source[openIndex]` equal to `{` or `[`, return the index of its matching closing token.
 */
function findMatchingDelimiter(source, openIndex) {
  const open = source[openIndex]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let quote = null
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === open) depth += 1
    else if (ch === close) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function collectTopLevelBindings(cleanSource) {
  const stringConsts = new Map()
  const stringArrayConsts = new Map()

  for (const match of cleanSource.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(['"`])([^'"`]+)\2/g)) {
    stringConsts.set(match[1], match[3])
  }

  for (const match of cleanSource.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\[/g)) {
    const openIdx = match.index + match[0].length - 1
    const closeIdx = findMatchingDelimiter(cleanSource, openIdx)
    if (closeIdx < 0) continue
    const body = cleanSource.slice(openIdx + 1, closeIdx)
    stringArrayConsts.set(match[1], parseStringArrayBody(body, stringConsts, stringArrayConsts))
  }

  return { stringConsts, stringArrayConsts }
}

function parseStringArrayBody(body, stringConsts, stringArrayConsts) {
  const items = []
  let i = 0
  while (i < body.length) {
    const ch = body[i]
    if (ch === '\'' || ch === '"' || ch === '`') {
      let end = i + 1
      while (end < body.length) {
        if (body[end] === '\\') {
          end += 2
          continue
        }
        if (body[end] === ch) break
        end += 1
      }
      const value = body.slice(i + 1, end)
      if (value) items.push(value)
      i = end + 1
      continue
    }
    if (body.startsWith('...', i)) {
      const rest = body.slice(i + 3).match(/^\s*([A-Za-z_$][\w$]*)/)
      if (rest) {
        const arr = stringArrayConsts.get(rest[1])
        if (arr) items.push(...arr)
        i += 3 + rest[0].length
        continue
      }
    }
    const ident = body.slice(i).match(/^([A-Za-z_$][\w$]*)/)
    if (ident) {
      const resolved = stringConsts.get(ident[1])
      if (resolved) items.push(resolved)
      i += ident[1].length
      continue
    }
    i += 1
  }
  return items
}

function resolveArrayValue(bodyAfterColon, bindings) {
  const trimmed = bodyAfterColon.trimStart()
  if (trimmed.startsWith('[')) {
    const closeIdx = findMatchingDelimiter(trimmed, 0)
    if (closeIdx < 0) return []
    return parseStringArrayBody(trimmed.slice(1, closeIdx), bindings.stringConsts, bindings.stringArrayConsts)
  }
  const ident = trimmed.match(/^([A-Za-z_$][\w$]*)/)
  if (ident && bindings.stringArrayConsts.has(ident[1])) {
    return bindings.stringArrayConsts.get(ident[1])
  }
  return []
}

function resolveEntityIdFromMatch(match, bindings) {
  if (match[2]) return match[2]
  if (match[3]) {
    const ref = match[3]
    const eMatch = ref.match(/^E\.([a-z0-9_]+)\.([a-z0-9_]+)$/i)
    if (eMatch) return `${eMatch[1]}:${eMatch[2]}`
    return bindings.stringConsts.get(ref) ?? null
  }
  return null
}

function parseEncryptionSource(source, relFile) {
  const clean = stripComments(source)
  const bindings = collectTopLevelBindings(clean)
  const entries = []

  for (const match of clean.matchAll(/\bentityId\s*:\s*(?:(['"`])([^'"`]+)\1|([A-Za-z_$][\w$.]*))/g)) {
    const entityId = resolveEntityIdFromMatch(match, bindings)
    if (!entityId || !entityId.includes(':')) continue

    // Find enclosing object literal
    let openBrace = match.index
    let depth = 0
    while (openBrace >= 0) {
      if (clean[openBrace] === '}') depth += 1
      else if (clean[openBrace] === '{') {
        if (depth === 0) break
        depth -= 1
      }
      openBrace -= 1
    }
    if (openBrace < 0) continue
    const closeBrace = findMatchingDelimiter(clean, openBrace)
    if (closeBrace < 0) continue
    const block = clean.slice(openBrace, closeBrace + 1)

    const fieldsMatch = block.match(/\bfields\s*:\s*\[/)
    if (!fieldsMatch) continue
    const fieldsOpen = fieldsMatch.index + fieldsMatch[0].length - 1
    const fieldsClose = findMatchingDelimiter(block, fieldsOpen)
    if (fieldsClose < 0) continue
    const fieldsBody = block.slice(fieldsOpen + 1, fieldsClose)

    const fields = []
    for (const fm of fieldsBody.matchAll(/\bfield\s*:\s*(?:(['"`])([^'"`]+)\1|([A-Za-z_$][\w$]*))/g)) {
      const name = fm[2] ?? bindings.stringConsts.get(fm[3])
      if (name) fields.push(name)
    }

    entries.push({ entityId, fields, file: relFile })
  }

  return entries
}

function parseSearchSource(source, relFile) {
  const clean = stripComments(source)
  const bindings = collectTopLevelBindings(clean)
  const entities = new Map()

  for (const match of clean.matchAll(/\bentityId\s*:\s*(?:(['"`])([^'"`]+)\1|([A-Za-z_$][\w$.]*))/g)) {
    const entityId = resolveEntityIdFromMatch(match, bindings)
    if (!entityId || !entityId.includes(':')) continue

    let openBrace = match.index
    let depth = 0
    while (openBrace >= 0) {
      if (clean[openBrace] === '}') depth += 1
      else if (clean[openBrace] === '{') {
        if (depth === 0) break
        depth -= 1
      }
      openBrace -= 1
    }
    if (openBrace < 0) continue
    const closeBrace = findMatchingDelimiter(clean, openBrace)
    if (closeBrace < 0) continue
    const block = clean.slice(openBrace, closeBrace + 1)

    const tokenExcluded = new Set()
    const jsonTokenPaths = new Map()

    const fpMatch = block.match(/\bfieldPolicy\s*:\s*\{/)
    if (fpMatch) {
      const fpOpen = fpMatch.index + fpMatch[0].length - 1
      const fpClose = findMatchingDelimiter(block, fpOpen)
      if (fpClose > fpOpen) {
        const fpBody = block.slice(fpOpen + 1, fpClose)

        const teMatch = fpBody.match(/\btokenExcluded\s*:/)
        if (teMatch) {
          const excluded = resolveArrayValue(fpBody.slice(teMatch.index + teMatch[0].length), bindings)
          for (const field of excluded) {
            for (const variant of fieldVariants(field)) tokenExcluded.add(variant)
          }
        }

        const jtpMatch = fpBody.match(/\bjsonTokenPaths\s*:\s*\{/)
        if (jtpMatch) {
          const jtpOpen = jtpMatch.index + jtpMatch[0].length - 1
          const jtpClose = findMatchingDelimiter(fpBody, jtpOpen)
          if (jtpClose > jtpOpen) {
            const jtpBody = fpBody.slice(jtpOpen + 1, jtpClose)
            for (const entryMatch of jtpBody.matchAll(/(?:(['"`])([^'"`]+)\1|([A-Za-z_$][\w$]*))\s*:/g)) {
              const fieldName = entryMatch[2] ?? entryMatch[3]
              if (!fieldName) continue
              const paths = resolveArrayValue(jtpBody.slice(entryMatch.index + entryMatch[0].length), bindings)
              for (const variant of fieldVariants(fieldName)) {
                jsonTokenPaths.set(variant, paths)
              }
            }
          }
        }
      }
    }

    const existing = entities.get(entityId) ?? {
      file: relFile,
      tokenExcluded: new Set(),
      jsonTokenPaths: new Map(),
    }
    for (const item of tokenExcluded) existing.tokenExcluded.add(item)
    for (const [k, v] of jsonTokenPaths) existing.jsonTokenPaths.set(k, v)
    entities.set(entityId, existing)
  }

  return entities
}

function evaluateAudit(encryptionEntries, searchByEntity) {
  const missingDecisions = []
  const contradictoryDecisions = []
  const emptyPathDecisions = []

  for (const entry of encryptionEntries) {
    const searchPolicy = searchByEntity.get(entry.entityId)
    if (!searchPolicy) continue

    for (const field of entry.fields) {
      if (!isStructuredJsonFieldName(field)) continue
      const variants = [...fieldVariants(field)]
      const isExcluded = variants.some((v) => searchPolicy.tokenExcluded.has(v))
      const matchedPaths = variants
        .map((v) => searchPolicy.jsonTokenPaths.get(v))
        .find((paths) => paths !== undefined)
      const hasPaths = matchedPaths !== undefined

      if (!isExcluded && !hasPaths) {
        missingDecisions.push(
          `${entry.entityId}.${field} (encrypted in ${entry.file}, configured in ${searchPolicy.file})`,
        )
      } else if (isExcluded && hasPaths) {
        contradictoryDecisions.push(
          `${entry.entityId}.${field} is listed in BOTH tokenExcluded and jsonTokenPaths (${searchPolicy.file})`,
        )
      } else if (hasPaths && matchedPaths.length === 0) {
        emptyPathDecisions.push(
          `${entry.entityId}.${field} has empty jsonTokenPaths (${searchPolicy.file}) — use tokenExcluded instead`,
        )
      }
    }
  }

  return { missingDecisions, contradictoryDecisions, emptyPathDecisions }
}

function discoverModuleFiles() {
  const encryptionFiles = []
  const searchFiles = []
  const workspaceRoots = [path.join(REPO_ROOT, 'packages'), path.join(REPO_ROOT, 'apps')]

  for (const root of workspaceRoots) {
    if (!fs.existsSync(root)) continue
    for (const pkgEntry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!pkgEntry.isDirectory() || IGNORED_DIRS.has(pkgEntry.name)) continue
      const modulesDir = path.join(root, pkgEntry.name, 'src', 'modules')
      if (!fs.existsSync(modulesDir)) continue
      for (const modEntry of fs.readdirSync(modulesDir, { withFileTypes: true })) {
        if (!modEntry.isDirectory() || IGNORED_DIRS.has(modEntry.name)) continue
        const modDir = path.join(modulesDir, modEntry.name)
        const encPath = path.join(modDir, 'encryption.ts')
        if (fs.existsSync(encPath) && isModuleEncryptionFile(encPath)) {
          encryptionFiles.push(encPath)
        }
        const searchPath = path.join(modDir, 'search.ts')
        if (fs.existsSync(searchPath) && isModuleSearchFile(searchPath)) {
          searchFiles.push(searchPath)
        }
      }
    }
  }

  return {
    encryptionFiles: encryptionFiles.sort(),
    searchFiles: searchFiles.sort(),
  }
}

let cachedAuditState = null

function collectRepoAuditState() {
  if (cachedAuditState) return cachedAuditState
  const { encryptionFiles, searchFiles } = discoverModuleFiles()

  const searchByEntity = new Map()
  for (const file of searchFiles) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/')
    for (const [entityId, policy] of parseSearchSource(fs.readFileSync(file, 'utf8'), rel)) {
      const existing = searchByEntity.get(entityId)
      if (!existing) {
        searchByEntity.set(entityId, policy)
      } else {
        for (const item of policy.tokenExcluded) existing.tokenExcluded.add(item)
        for (const [k, v] of policy.jsonTokenPaths) existing.jsonTokenPaths.set(k, v)
      }
    }
  }

  const encryptionEntries = encryptionFiles.flatMap((file) => {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/')
    return parseEncryptionSource(fs.readFileSync(file, 'utf8'), rel)
  })
  cachedAuditState = { encryptionFiles, searchFiles, encryptionEntries, searchByEntity }
  return cachedAuditState
}

test('search-token policy audit discovers real module encryption.ts and search.ts declarations', () => {
  const { encryptionFiles, searchFiles, searchByEntity } = collectRepoAuditState()
  assert.ok(encryptionFiles.length >= 10, `expected >=10 encryption.ts files, got ${encryptionFiles.length}`)
  assert.ok(searchFiles.length >= 10, `expected >=10 search.ts files, got ${searchFiles.length}`)
  assert.ok(searchByEntity.has('sales:sales_order'), 'expected sales:sales_order in search.ts audit')
  assert.ok(searchByEntity.has('sales:sales_quote'), 'expected sales:sales_quote in search.ts audit')
  assert.ok(searchByEntity.has('phone_calls:phone_call'), 'expected phone_calls:phone_call in search.ts audit')
  assert.ok(searchByEntity.has('warranty_claims:warranty_claim'), 'expected E.warranty_claims.warranty_claim resolution')
})

test('every encrypted structured JSON field on a search.ts entity has an explicit tokenExcluded or jsonTokenPaths decision', () => {
  const { encryptionEntries, searchByEntity } = collectRepoAuditState()
  const { missingDecisions, contradictoryDecisions, emptyPathDecisions } = evaluateAudit(
    encryptionEntries,
    searchByEntity,
  )

  assert.deepEqual(
    missingDecisions,
    [],
    'Encrypted structured JSON fields on searchable entities must declare either fieldPolicy.tokenExcluded or fieldPolicy.jsonTokenPaths in search.ts:\n  - '
      + missingDecisions.join('\n  - '),
  )
  assert.deepEqual(
    contradictoryDecisions,
    [],
    'Fields must not be both tokenExcluded and configured in jsonTokenPaths:\n  - '
      + contradictoryDecisions.join('\n  - '),
  )
  assert.deepEqual(
    emptyPathDecisions,
    [],
    'jsonTokenPaths entries must be non-empty:\n  - ' + emptyPathDecisions.join('\n  - '),
  )
})

test('audit catches missing, contradictory, and empty jsonTokenPaths decisions on synthetic modules', () => {
  const encEntries = parseEncryptionSource(
    `
    export const defaultEncryptionMaps = [
      {
        entityId: 'demo:order',
        fields: [
          { field: 'totals_snapshot' },
          { field: 'customer_snapshot' },
          { field: 'metadata' },
        ],
      },
    ]
    `,
    'demo/encryption.ts',
  )
  const searchMap = parseSearchSource(
    `
    export const searchConfig = {
      entities: [
        {
          entityId: 'demo:order',
          fieldPolicy: {
            tokenExcluded: ['customer_snapshot'],
            jsonTokenPaths: {
              customer_snapshot: ['customer.displayName'],
              metadata: [],
            },
          },
        },
      ],
    }
    `,
    'demo/search.ts',
  )

  const result = evaluateAudit(encEntries, searchMap)
  assert.equal(result.missingDecisions.length, 1)
  assert.match(result.missingDecisions[0], /demo:order\.totals_snapshot/)
  assert.equal(result.contradictoryDecisions.length, 1)
  assert.match(result.contradictoryDecisions[0], /demo:order\.customer_snapshot/)
  assert.equal(result.emptyPathDecisions.length, 1)
  assert.match(result.emptyPathDecisions[0], /demo:order\.metadata/)
})
