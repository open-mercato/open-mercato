import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const dockerfile = readFileSync(new URL('../../template/Dockerfile', import.meta.url), 'utf-8')
const runnerStage = dockerfile.slice(dockerfile.indexOf('AS runner'))

test('runner stage does not recursively chown /app (it duplicates every file into a new layer)', () => {
  assert.doesNotMatch(runnerStage, /chown\s+-R\s+\S+\s+\/app(\s|$)/)
})

test('runner stage copies .mercato once, owned by the runtime user', () => {
  assert.doesNotMatch(runnerStage, /COPY[^\n]*\/app\/\.mercato\/next/)
  assert.equal(runnerStage.match(/COPY[^\n]*--from=builder \/app\/\.mercato \.\/\.mercato/g)?.length, 1)
  assert.match(runnerStage, /COPY --chown=omuser:omuser --from=builder \/app\/\.mercato \.\/\.mercato/)
})

test('runner stage owns the runtime write targets without recursion', () => {
  assert.ok(runnerStage.indexOf('adduser -D -u 1001 omuser') < runnerStage.indexOf('COPY --chown=omuser:omuser'))
  assert.match(runnerStage, /mkdir -p \/app\/storage \/app\/node_modules\/\.cache/)
  assert.match(runnerStage, /chown omuser:omuser \/app \/app\/storage \/app\/node_modules\/\.cache/)
})

test('standalone production entry executes the stock CLI directly and honors custom package scripts', {
  skip: process.platform === 'win32',
}, (context) => {
  const template = fileURLToPath(new URL('../../template/', import.meta.url))
  const { scripts } = JSON.parse(readFileSync(path.join(template, 'package.json.template'), 'utf8'))
  const launcher = path.join(template, 'scripts/start-production.sh')
  assert.match(runnerStage, /^CMD \["sh", "\.\/scripts\/start-production\.sh"\]$/m)

  const app = mkdtempSync(path.join(tmpdir(), 'om-production-entry-'))
  context.after(() => rmSync(app, { recursive: true, force: true }))
  mkdirSync(path.join(app, 'scripts'))
  writeFileSync(path.join(app, 'scripts/mercato-cli.mjs'), 'console.log(process.pid, JSON.stringify(process.argv.slice(2)))')
  writeFileSync(path.join(app, 'yarn'), '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 17\n', { mode: 0o755 })
  const start = () => spawnSync('sh', [launcher, 'one argument'], {
    cwd: app, env: { ...process.env, PATH: app + path.delimiter + process.env.PATH }, encoding: 'utf8',
  })

  writeFileSync(path.join(app, 'package.json'), JSON.stringify({ scripts }))
  const stock = start()
  assert.equal(stock.status, 0, stock.stderr)
  assert.equal(stock.stdout.trim(), stock.pid + ' ["server","start","one argument"]')

  for (const override of [{ start: 'node custom.mjs' }, { mercato: 'node custom-cli.mjs' }]) {
    writeFileSync(path.join(app, 'package.json'), JSON.stringify({ scripts: { ...scripts, ...override } }))
    const custom = start()
    assert.equal(custom.status, 17)
    assert.equal(custom.stdout, 'start\none argument\n')
  }
})
