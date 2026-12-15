import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const VARIABLE = 'FORMS_ENCRYPTION_MASTER_KEY'
const SYNTHETIC_VALUE = 'synthetic-forms-master-key-for-compose-regression'
const COMPOSE_FILES = [
  'starters/docker/compose.fullapp.yml',
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
]
const ANCHOR = 'tenant-encryption-environment'

function readCompose(relPath) {
  return fs.readFileSync(path.resolve(ROOT, relPath), 'utf8')
}

function readTopLevelBlock(content, header) {
  const lines = content.split('\n')
  const start = lines.findIndex((line) => line.startsWith(header))
  assert.notStrictEqual(start, -1, `missing top-level block ${header}`)
  const block = []
  for (const line of lines.slice(start + 1)) {
    if (line.length > 0 && !line.startsWith(' ')) break
    block.push(line)
  }
  return block.join('\n')
}

function readService(content, name) {
  const services = readTopLevelBlock(content, 'services:')
  const lines = services.split('\n')
  const start = lines.findIndex((line) => line === `  ${name}:`)
  assert.notStrictEqual(start, -1, `missing service ${name}`)
  const block = []
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/.test(line)) break
    block.push(line)
  }
  return block.join('\n')
}

function mergesSharedEnvironment(service) {
  const merge = service.match(/^ {4}environment:\s*\n {6}<<: ([^\n]+)$/m)?.[1]?.trim()
  if (!merge) return false
  const aliases = merge.startsWith('[') && merge.endsWith(']')
    ? merge.slice(1, -1).split(',').map((alias) => alias.trim())
    : [merge]
  return aliases.includes(`*${ANCHOR}`)
}

function interpolate(expression, env) {
  const match = expression.match(/^\$\{([A-Z0-9_]+)(?::-(.*))?\}$/)
  assert.ok(match, `unsupported interpolation ${expression}`)
  const [, name, fallback = ''] = match
  const value = env[name]
  return value === undefined || value === '' ? fallback : value
}

for (const relPath of COMPOSE_FILES) {
  test(`${relPath} interpolates ${VARIABLE} into the shared tenant encryption environment`, () => {
    const shared = readTopLevelBlock(readCompose(relPath), `x-${ANCHOR}:`)
    const entry = shared.split('\n').find((line) => line.trim().startsWith(`${VARIABLE}:`))
    assert.ok(entry, `${relPath} must declare ${VARIABLE} in the shared encryption environment`)
    const expression = entry.slice(entry.indexOf(':') + 1).trim()

    assert.equal(interpolate(expression, { [VARIABLE]: SYNTHETIC_VALUE }), SYNTHETIC_VALUE)
    assert.equal(interpolate(expression, {}), '')
  })

  test(`${relPath} hands the shared encryption environment to encryption-preflight and the app`, () => {
    const content = readCompose(relPath)

    assert.match(
      readService(content, 'encryption-preflight'),
      new RegExp(`^ {4}environment: \\*${ANCHOR}$`, 'm'),
      `${relPath} must pass the shared environment to encryption-preflight`,
    )
    assert.ok(
      mergesSharedEnvironment(readService(content, 'app')),
      `${relPath} must merge the shared environment into the app service`,
    )
  })

  test(`${relPath} does not shadow ${VARIABLE} inside consuming services`, () => {
    const content = readCompose(relPath)
    for (const service of ['encryption-preflight', 'app']) {
      assert.doesNotMatch(
        readService(content, service),
        new RegExp(`^\\s+${VARIABLE}:`, 'm'),
        `${relPath} ${service} must inherit ${VARIABLE} from the shared environment only`,
      )
    }
  })
}

test('the canonical, compatibility and standalone compose files declare the same forms key forwarding', () => {
  const declarations = COMPOSE_FILES.map((relPath) => {
    const shared = readTopLevelBlock(readCompose(relPath), `x-${ANCHOR}:`)
    return shared.split('\n').find((line) => line.trim().startsWith(`${VARIABLE}:`))?.trim()
  })
  assert.equal(new Set(declarations).size, 1)
  assert.ok(declarations[0])
})

test('shared environment inheritance accepts scalar and sequence merges with the exact tenant anchor', () => {
  for (const merge of [
    `*${ANCHOR}`,
    `[*${ANCHOR}, *audit-logs-environment]`,
    `[*audit-logs-environment, *${ANCHOR}]`,
  ]) {
    assert.equal(mergesSharedEnvironment(`    environment:\n      <<: ${merge}`), true)
  }
  for (const merge of [
    '*audit-logs-environment',
    '[*audit-logs-environment]',
    `*${ANCHOR}-other`,
    `[*${ANCHOR}-other, *audit-logs-environment]`,
    `"*${ANCHOR}"`,
  ]) {
    assert.equal(mergesSharedEnvironment(`    environment:\n      <<: ${merge}`), false)
  }
  assert.equal(mergesSharedEnvironment('    environment:\n      NODE_ENV: production'), false)
  assert.equal(mergesSharedEnvironment(`    labels:\n      <<: *${ANCHOR}`), false)
})
