import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const initOrMigratePath = path.join(repoRoot, 'docker/scripts/init-or-migrate.sh')
const expectedInitCommand = 'mercato init --no-examples --no-demo-users'
const expectedSyncCommand = fs
  .readFileSync(initOrMigratePath, 'utf8')
  .match(/SYNC_ROLE_ACLS_COMMAND="\$\{SYNC_ROLE_ACLS_COMMAND:-yarn ([^}]+)\}"/)?.[1]
assert.ok(expectedSyncCommand, 'Expected SYNC_ROLE_ACLS_COMMAND default in docker/scripts/init-or-migrate.sh')

const productionComposeFiles = [
  'starters/docker/compose.fullapp.yml',
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
]

const productionEntrypoints = [
  {
    name: 'docker/scripts/railway-entrypoint.sh',
    markerRelativePath: 'storage/.initialized',
    needsStorageDir: true,
  },
  {
    name: 'packages/create-app/template/scripts/railway-start.sh',
    markerRelativePath: 'init-marker/.seeded',
    needsStorageDir: false,
  },
]

const devEntrypoints = [
  'docker/scripts/dev-entrypoint.sh',
  'packages/create-app/template/docker/scripts/dev-entrypoint.sh',
  'docker/preview/preview-entrypoint.sh',
]

function createHarness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-prod-init-'))
  const binDir = path.join(tempDir, 'bin')
  const appDir = path.join(tempDir, 'app')
  const storageDir = path.join(appDir, 'storage')
  const scriptsDir = path.join(appDir, 'docker/scripts')
  const markerDir = path.join(tempDir, 'init-marker')
  const yarnLog = path.join(tempDir, 'yarn.log')
  const startLog = path.join(tempDir, 'start.log')
  const markerFile = path.join(markerDir, '.seeded')

  fs.mkdirSync(binDir, { recursive: true })
  fs.mkdirSync(storageDir, { recursive: true })
  fs.mkdirSync(scriptsDir, { recursive: true })
  fs.mkdirSync(markerDir, { recursive: true })
  fs.mkdirSync(path.join(appDir, '.mercato/generated'), { recursive: true })
  fs.mkdirSync(path.join(appDir, 'scripts'), { recursive: true })

  fs.copyFileSync(initOrMigratePath, path.join(scriptsDir, 'init-or-migrate.sh'))
  fs.writeFileSync(
    path.join(scriptsDir, 'encryption-preflight.mjs'),
    `
      import { spawnSync } from 'node:child_process'
      const shellFlags = process.argv[4] === '--non-login-shell' ? '-c' : '-lc'
      const result = spawnSync('sh', [shellFlags, process.argv[3]], { stdio: 'inherit', env: process.env })
      process.exit(result.status ?? 1)
    `,
  )
  fs.writeFileSync(
    path.join(appDir, 'scripts/start-production.sh'),
    `#!/bin/sh\nprintf '%s\\n' started >> ${JSON.stringify(startLog)}\n`,
    { mode: 0o755 },
  )
  fs.writeFileSync(
    path.join(binDir, 'sudo'),
    '#!/bin/sh\nexit 0\n',
    { mode: 0o755 },
  )
  fs.writeFileSync(
    path.join(binDir, 'yarn'),
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(yarnLog)}
if [ "\${TEST_INIT_REPORTS_EXISTING_USERS:-0}" = "1" ] && [ "$1" = "mercato" ] && [ "$2" = "init" ]; then
  echo "Initialization aborted: found 2 existing user(s) in the database."
  exit 1
fi
exit 0
`,
    { mode: 0o755 },
  )

  return {
    appDir,
    binDir,
    markerFile,
    scriptsDir,
    startLog,
    storageDir,
    tempDir,
    yarnLog,
    cleanup() {
      fs.rmSync(tempDir, { recursive: true, force: true })
    },
    readYarnLog() {
      return fs.existsSync(yarnLog)
        ? fs.readFileSync(yarnLog, 'utf8').trim().split('\n').filter(Boolean)
        : []
    },
    resetYarnLog() {
      fs.rmSync(yarnLog, { force: true })
    },
  }
}

function runComposeBoot(relPath, harness, extraEnv = {}) {
  const doc = parse(fs.readFileSync(path.join(repoRoot, relPath), 'utf8'))
  const [shell, flags, script] = doc.services.app.command
  const adaptedScript = script
    .replaceAll('/app/docker/scripts/init-or-migrate.sh', path.join(harness.scriptsDir, 'init-or-migrate.sh'))
    .replace(/exec sh \.\/scripts\/start-production\.sh|yarn start/, `printf '%s\\n' started >> ${JSON.stringify(harness.startLog)}`)

  return spawnSync(shell, [flags, adaptedScript], {
    cwd: harness.appDir,
    env: {
      PATH: `${harness.binDir}:${process.env.PATH}`,
      INIT_MARKER_FILE: harness.markerFile,
      INIT_COMMAND: 'yarn initialize',
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 15_000,
  })
}

function runEntrypointBoot(entrypoint, harness, extraEnv = {}) {
  const source = fs.readFileSync(path.join(repoRoot, entrypoint.name), 'utf8')
  const adaptedSource = source
    .replaceAll('/app/apps/mercato/storage', harness.storageDir)
    .replaceAll('/app/docker/scripts/init-or-migrate.sh', path.join(harness.scriptsDir, 'init-or-migrate.sh'))
    .replaceAll('exec yarn start', `printf '%s\\n' started >> ${JSON.stringify(harness.startLog)}`)

  const scriptPath = path.join(harness.tempDir, path.basename(entrypoint.name))
  fs.writeFileSync(scriptPath, adaptedSource, { mode: 0o755 })

  return spawnSync('sh', [scriptPath], {
    cwd: harness.appDir,
    env: {
      PATH: `${harness.binDir}:${process.env.PATH}`,
      ...(entrypoint.needsStorageDir ? {} : { INIT_MARKER_FILE: harness.markerFile }),
      INIT_COMMAND: 'yarn initialize',
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 15_000,
  })
}

for (const relPath of productionComposeFiles) {
  test(`${relPath} suppresses examples and demo users on fresh boot and preserves marker/migration/recovery behavior`, () => {
    const harness = createHarness()
    try {
      // Fresh boot runs safe init (ignoring any inherited INIT_COMMAND) and creates marker.
      const firstRun = runComposeBoot(relPath, harness)
      assert.equal(firstRun.status, 0, firstRun.stderr || firstRun.stdout)
      assert.deepEqual(harness.readYarnLog(), [expectedInitCommand])
      assert.equal(fs.existsSync(harness.markerFile), true)

      // Subsequent boot runs migrations and role ACL sync only.
      harness.resetYarnLog()
      const secondRun = runComposeBoot(relPath, harness)
      assert.equal(secondRun.status, 0, secondRun.stderr || secondRun.stdout)
      assert.deepEqual(harness.readYarnLog(), ['db:migrate', expectedSyncCommand])

      // Missing marker on an already-initialized database still recovers via migrate + ACL sync.
      fs.rmSync(harness.markerFile)
      harness.resetYarnLog()
      const recoveryRun = runComposeBoot(relPath, harness, { TEST_INIT_REPORTS_EXISTING_USERS: '1' })
      assert.equal(recoveryRun.status, 0, recoveryRun.stderr || recoveryRun.stdout)
      assert.deepEqual(harness.readYarnLog(), [
        expectedInitCommand,
        'db:migrate',
        expectedSyncCommand,
      ])
      assert.equal(fs.existsSync(harness.markerFile), true)
    } finally {
      harness.cleanup()
    }
  })
}

for (const entrypoint of productionEntrypoints) {
  test(`${entrypoint.name} suppresses examples and demo users on fresh boot and preserves marker/migration/recovery behavior`, () => {
    const harness = createHarness()
    const expectedMarker = entrypoint.needsStorageDir
      ? path.join(harness.appDir, entrypoint.markerRelativePath)
      : harness.markerFile

    try {
      const firstRun = runEntrypointBoot(entrypoint, harness)
      assert.equal(firstRun.status, 0, firstRun.stderr || firstRun.stdout)
      assert.deepEqual(harness.readYarnLog(), [expectedInitCommand])
      assert.equal(fs.existsSync(expectedMarker), true)

      harness.resetYarnLog()
      const secondRun = runEntrypointBoot(entrypoint, harness)
      assert.equal(secondRun.status, 0, secondRun.stderr || secondRun.stdout)
      assert.deepEqual(harness.readYarnLog(), ['db:migrate', expectedSyncCommand])

      fs.rmSync(expectedMarker)
      harness.resetYarnLog()
      const recoveryRun = runEntrypointBoot(entrypoint, harness, { TEST_INIT_REPORTS_EXISTING_USERS: '1' })
      assert.equal(recoveryRun.status, 0, recoveryRun.stderr || recoveryRun.stdout)
      assert.deepEqual(harness.readYarnLog(), [
        expectedInitCommand,
        'db:migrate',
        expectedSyncCommand,
      ])
      assert.equal(fs.existsSync(expectedMarker), true)
    } finally {
      harness.cleanup()
    }
  })
}

for (const relPath of devEntrypoints) {
  test(`${relPath} preserves local dev/demo init defaults`, () => {
    const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
    assert.doesNotMatch(content, /--no-examples/)
    assert.doesNotMatch(content, /--no-demo-users/)
  })
}
