import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const fixtures = path.dirname(fileURLToPath(import.meta.url))
const workspace = path.resolve(fixtures, '..')
const output = mkdtempSync(path.join(tmpdir(), 'mercato-queue-partner-'))
const isolatedApp = path.join(output, 'app')
const subprocessTimeout = 60_000

try {
  assert(existsSync(path.join(workspace, 'dist', 'driver-runtime.js')), 'Build the queue provider web and worker dependencies first')
  execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', output, './partner-driver'], {
    cwd: fixtures, encoding: 'utf8', timeout: subprocessTimeout,
  })
  const tarball = readdirSync(output).find((name) => name.endsWith('.tgz'))
  assert(tarball, 'The partner fixture must pack successfully')
  mkdirSync(isolatedApp)
  writeFileSync(path.join(isolatedApp, 'package.json'), JSON.stringify({ name: 'packed-partner-consumer', private: true, type: 'module' }))
  execFileSync('npm', [
    'install', path.join(output, tarball), '--offline', '--ignore-scripts', '--legacy-peer-deps',
    '--no-package-lock', '--no-audit', '--no-fund',
  ], { cwd: isolatedApp, encoding: 'utf8', timeout: subprocessTimeout })
  const scope = path.join(isolatedApp, 'node_modules', '@open-mercato')
  mkdirSync(scope)
  symlinkSync(workspace, path.join(scope, 'queue'), 'junction')
  const runner = path.join(isolatedApp, 'partner-roundtrip.mjs')
  copyFileSync(path.join(fixtures, 'partner-roundtrip.mjs'), runner)
  for (const enterprise of ['false', 'true']) {
    const marker = randomUUID()
    const env = {
      ...process.env,
      OM_ENABLE_ENTERPRISE_MODULES: enterprise,
      QUEUE_STRATEGY: 'npm:@queue-fixture/mercato-partner-driver',
      QUEUE_ROUTES: JSON.stringify({ baseline: 'local', queues: {
        'example-todos-bulk-complete': { baseDir: path.join(output, `external-${marker}`) },
      } }),
      QUEUE_BASE_DIR: path.join(output, `default-${marker}`),
    }
    for (const operation of ['produce', 'consume']) {
      execFileSync(process.execPath, [runner, operation, marker], {
        cwd: isolatedApp, env, stdio: 'inherit', timeout: subprocessTimeout,
      })
    }
    console.log(`Packed partner fixture delivered across processes with Enterprise=${enterprise}`)
  }
} finally {
  rmSync(output, { recursive: true, force: true })
}
