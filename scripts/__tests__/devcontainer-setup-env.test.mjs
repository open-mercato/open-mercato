import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const script = path.join(root, '.devcontainer/scripts/setup-env.sh')
const gnuSed = spawnSync('sed', ['--version'], { encoding: 'utf8' }).status === 0

const EXAMPLE = [
  'DATABASE_URL=postgres://postgres:postgres@localhost:5432/open-mercato',
  '# REDIS_URL=redis://localhost:6379',
  '# MEILISEARCH_HOST=http://localhost:7700',
  'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=',
  'TENANT_DATA_ENCRYPTION_KEY=',
  'LOOKUP_HASH_PEPPER=',
  'NEW_SETTING=from-example',
  '',
].join('\n')

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcontainer-env-'))
  fs.mkdirSync(path.join(dir, 'apps/mercato'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'apps/mercato/.env.example'), EXAMPLE)
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin)
  if (!gnuSed) {
    fs.writeFileSync(path.join(bin, 'sed'), '#!/usr/bin/env bash\nif [ "$1" = "-i" ]; then shift; exec /usr/bin/sed -i "" "$@"; fi\nexec /usr/bin/sed "$@"\n', { mode: 0o755 })
  }
  return { dir, bin, envPath: path.join(dir, 'apps/mercato/.env') }
}

function run({ dir, bin }) {
  const result = spawnSync('bash', [script], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test('without an existing .env the file is generated from .env.example as before', () => {
  const ws = workspace()
  run(ws)
  const content = fs.readFileSync(ws.envPath, 'utf8')
  assert.match(content, /@postgres:5432/)
  assert.match(content, /^TENANT_DATA_ENCRYPTION_FALLBACK_KEY=$/m)
  assert.match(content, /^LOOKUP_HASH_PEPPER=$/m)
})

test('a rebuild keeps the non-empty key, legacy key and pepper of the existing .env and resets the rest', () => {
  const ws = workspace()
  fs.writeFileSync(ws.envPath, [
    'DATABASE_URL=postgres://edited@localhost:5432/x',
    'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=filled-key',
    'export TENANT_DATA_ENCRYPTION_KEY="legacy key"',
    'LOOKUP_HASH_PEPPER=pepper',
    'NEW_SETTING=edited',
    '',
  ].join('\n'))
  const stdout = run(ws)
  const content = fs.readFileSync(ws.envPath, 'utf8')
  assert.match(content, /^TENANT_DATA_ENCRYPTION_FALLBACK_KEY=filled-key$/m)
  assert.match(content, /^TENANT_DATA_ENCRYPTION_KEY="legacy key"$/m)
  assert.match(content, /^LOOKUP_HASH_PEPPER=pepper$/m)
  assert.match(content, /^NEW_SETTING=from-example$/m)
  assert.match(content, /@postgres:5432\/open-mercato/)
  assert.equal(content.match(/TENANT_DATA_ENCRYPTION_FALLBACK_KEY=/g).length, 1)
  assert.match(stdout, /Kept from the previous/)
})

test('empty values in the existing .env are not kept', () => {
  const fresh = workspace()
  run(fresh)
  const ws = workspace()
  fs.writeFileSync(ws.envPath, 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=""\nLOOKUP_HASH_PEPPER=\n')
  const stdout = run(ws)
  assert.equal(fs.readFileSync(ws.envPath, 'utf8'), fs.readFileSync(fresh.envPath, 'utf8'))
  assert.doesNotMatch(stdout, /Kept from the previous/)
})

test('a kept key whose line is missing from .env.example is appended', () => {
  const ws = workspace()
  fs.writeFileSync(path.join(ws.dir, 'apps/mercato/.env.example'), 'DATABASE_URL=postgres://postgres:postgres@localhost:5432/x\n')
  fs.writeFileSync(ws.envPath, 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=filled-key\n')
  run(ws)
  assert.match(fs.readFileSync(ws.envPath, 'utf8'), /^TENANT_DATA_ENCRYPTION_FALLBACK_KEY=filled-key$/m)
})

test('a rebuild keeps values written with spaces around the name or the equals sign', () => {
  const ws = workspace()
  fs.writeFileSync(ws.envPath, [
    'TENANT_DATA_ENCRYPTION_FALLBACK_KEY = spaced-key',
    '  LOOKUP_HASH_PEPPER=indented-pepper',
    '  export TENANT_DATA_ENCRYPTION_KEY =legacy',
    '',
  ].join('\n'))
  run(ws)
  const content = fs.readFileSync(ws.envPath, 'utf8')
  assert.match(content, /^TENANT_DATA_ENCRYPTION_FALLBACK_KEY=spaced-key$/m)
  assert.match(content, /^LOOKUP_HASH_PEPPER=indented-pepper$/m)
  assert.match(content, /^TENANT_DATA_ENCRYPTION_KEY=legacy$/m)
  assert.equal(content.match(/TENANT_DATA_ENCRYPTION_FALLBACK_KEY/g).length, 1)
})
