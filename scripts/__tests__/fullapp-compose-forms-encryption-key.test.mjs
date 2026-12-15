import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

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
    const compose = parse(readCompose(relPath), { merge: true })
    const shared = compose[`x-${ANCHOR}`]
    assert.ok(Object.hasOwn(shared, VARIABLE), `${relPath} must declare the shared forms key`)

    for (const service of ['encryption-preflight', 'app']) {
      const environment = compose.services[service].environment
      for (const [name, value] of Object.entries(shared)) {
        assert.deepEqual(
          environment[name],
          value,
          `${relPath} must forward shared ${name} to ${service}`,
        )
      }
    }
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
