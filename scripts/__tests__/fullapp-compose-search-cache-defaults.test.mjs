import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const COMPOSE_FILES = [
  'starters/docker/compose.fullapp.yml',
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
]

function extractServiceBlock(yaml, serviceName) {
  const lines = yaml.split('\n')
  const start = lines.findIndex((line) => line === `  ${serviceName}:`)
  assert.notStrictEqual(start, -1, `Expected service "${serviceName}" block`)
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^(?:  [a-zA-Z0-9_-]+:|[a-zA-Z0-9_-]+:)/.test(lines[i])) {
      end = i
      break
    }
  }
  return lines.slice(start + 1, end).join('\n')
}

for (const relativePath of COMPOSE_FILES) {
  test(`${relativePath} sets bounded CACHE_TTL, safe vector auto-indexing default, and forwards query-index env vars`, () => {
    const content = fs.readFileSync(path.resolve(ROOT, relativePath), 'utf8')
    const appBlock = extractServiceBlock(content, 'app')

    assert.match(appBlock, /^\s+CACHE_TTL:\s*\$\{CACHE_TTL:-300000\}\s*$/m)
    assert.match(
      appBlock,
      /^\s+OM_DISABLE_VECTOR_SEARCH_AUTOINDEXING:\s*\$\{OM_DISABLE_VECTOR_SEARCH_AUTOINDEXING:-true\}\s*$/m,
    )
    assert.doesNotMatch(
      appBlock,
      /OM_DISABLE_VECTOR_SEARCH_AUTOINDEXING:\s*\$\{OM_DISABLE_VECTOR_SEARCH_AUTOINDEXING:-false\}/,
    )
    assert.match(appBlock, /^\s+OM_QUERY_INDEX_ENTITY_BLOCKLIST:\s*\$\{OM_QUERY_INDEX_ENTITY_BLOCKLIST:-\}\s*$/m)
    assert.match(appBlock, /^\s+OPTIMIZE_INDEX_COVERAGE_STATS:\s*\$\{OPTIMIZE_INDEX_COVERAGE_STATS:-\}\s*$/m)
    assert.match(appBlock, /^\s+SCHEDULE_AUTO_REINDEX:\s*\$\{SCHEDULE_AUTO_REINDEX:-\}\s*$/m)
  })
}
