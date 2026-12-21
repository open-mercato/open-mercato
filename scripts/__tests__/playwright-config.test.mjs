import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const config = '.ai/qa/tests/playwright.config.ts'
const cli = createRequire(import.meta.url).resolve('@playwright/test/cli')

test('Playwright collects module specs without traversing transient queue locks', (context) => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'om-discovery-'))
  context.after(() => rmSync(fixture, { recursive: true, force: true }))
  function write(relative, contents) {
    const target = path.join(fixture, relative)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, contents)
  }
  for (const file of ['.gitignore', config, 'packages/cli/src/lib/testing/integration-discovery.ts']) {
    write(file, readFileSync(path.join(root, file)))
  }
  symlinkSync(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'junction')
  write('apps/mercato/src/modules.ts', "export const modules = [{id:'customers',from:'@open-mercato/core'}, {id:'sales',from:'@open-mercato/core'}]")
  for (const name of ['customers', 'sales']) {
    write(`packages/core/src/modules/${name}/index.ts`, '')
    write(`packages/core/src/modules/${name}/__integration__/${name}.spec.ts`,
      `import { test } from '@playwright/test'; test('${name} probe', () => {})`)
  }
  write('race.cjs', `
    const fs = require('node:fs')
    const read = fs.readdir
    fs.readdir = function (directory, ...args) {
      const callback = args.pop()
      return read.call(this, directory, ...args, (error, entries) => {
        if (!error && String(directory).endsWith('data-sync-export')) {
          fs.rmdirSync(require('node:path').join(directory, 'queue.lock'))
        }
        callback(error, entries)
      })
    }
  `)
  for (const [selection, modules, count] of [[[], '', 2], [['customers.spec.ts'], '', 1], [[], 'customers', 1]]) {
    mkdirSync(path.join(fixture, 'apps/mercato/.mercato/queue/data-sync-export/queue.lock'), { recursive: true })
    const result = spawnSync(process.execPath, ['-r', './race.cjs', cli, 'test', '-c', config, '--list', '--reporter=list', ...selection], {
      cwd: fixture, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, OM_INTEGRATION_MODULES: modules, OM_INTEGRATION_OVERLAY_ROOT: '' },
    })
    assert.equal(result.status, 0, result.stderr || result.error?.message)
    assert.match(result.stdout, /customers probe/)
    assert.equal(result.stdout.includes('sales probe'), count === 2, result.stdout)
  }
})

test('standalone Playwright configs prune ignored runtime directories', () => {
  for (const directory of ['template/.ai', 'agentic/shared/ai']) {
    const file = path.join(root, 'packages/create-app', directory, 'qa/tests/playwright.config.ts')
    const source = readFileSync(file, 'utf8')
    assert.match(source, /\brespectGitIgnore\s*:\s*true\b/, file)
    assert.match(source, /\.mercato/, file)
  }
})
