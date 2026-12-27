import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { assertDatabaseWriteAllowed } from '../dev-database-write-guard.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const pgPackageDir = path.dirname(createRequire(import.meta.url).resolve('pg/package.json'))

function createEntrypointHarness({ entrypointRelPath, isMonorepo }) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-dev-entrypoint-guard-'))
  const appDir = path.join(tempDir, 'app')
  const binDir = path.join(tempDir, 'bin')
  const tmpDir = path.join(tempDir, 'tmp')
  const yarnLog = path.join(tempDir, 'yarn.log')

  fs.mkdirSync(path.join(appDir, 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(appDir, 'docker', 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(appDir, 'node_modules'), { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  fs.mkdirSync(tmpDir, { recursive: true })

  // Mirror real guard script and provide a resolvable pg dependency for resolveDatabaseWriteTarget.
  fs.copyFileSync(
    path.join(ROOT, 'scripts', 'dev-database-write-guard.mjs'),
    path.join(appDir, 'scripts', 'dev-database-write-guard.mjs'),
  )
  fs.symlinkSync(pgPackageDir, path.join(appDir, 'node_modules', 'pg'), 'dir')
  fs.writeFileSync(path.join(appDir, 'package.json'), '{"name":"fixture-app","private":true}\n')

  if (isMonorepo) {
    fs.mkdirSync(path.join(appDir, 'apps', 'mercato'), { recursive: true })
    fs.writeFileSync(path.join(appDir, 'apps', 'mercato', 'package.json'), '{"name":"fixture-mercato","private":true}\n')
  } else {
    // Satisfy standalone template is_cli_ready() + install state check so yarn install is skipped.
    fs.mkdirSync(path.join(appDir, 'node_modules', '@open-mercato', 'cli', 'bin'), { recursive: true })
    fs.mkdirSync(path.join(appDir, 'node_modules', '.bin'), { recursive: true })
    fs.writeFileSync(path.join(appDir, 'node_modules', '.bin', 'mercato'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    fs.writeFileSync(path.join(appDir, 'node_modules', '@open-mercato', 'cli', 'bin', 'mercato'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  }

  fs.writeFileSync(path.join(appDir, 'docker', 'scripts', 'init-or-migrate.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  fs.writeFileSync(
    path.join(binDir, 'yarn'),
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(yarnLog)}
if [ "$1" = "install" ] && [ ! -e ${JSON.stringify(path.join(appDir, 'node_modules', 'pg'))} ]; then
  mkdir -p ${JSON.stringify(path.join(appDir, 'node_modules'))}
  ln -s ${JSON.stringify(pgPackageDir)} ${JSON.stringify(path.join(appDir, 'node_modules', 'pg'))}
fi
exit 0
`,
    { mode: 0o755 },
  )

  const rawEntrypoint = fs.readFileSync(path.join(ROOT, entrypointRelPath), 'utf8')
  const adaptedEntrypoint = rawEntrypoint
    .replaceAll('/app', appDir)
    .replaceAll('/tmp/docker-exec-skip-rebuilt.skip', path.join(tmpDir, 'docker-exec-skip-rebuilt.skip'))
  const entrypointPath = path.join(appDir, 'docker', 'scripts', 'dev-entrypoint.sh')
  fs.writeFileSync(entrypointPath, adaptedEntrypoint, { mode: 0o755 })

  return {
    appDir,
    binDir,
    tmpDir,
    entrypointPath,
    run(extraEnv = {}, { skipRebuild = false } = {}) {
      fs.rmSync(yarnLog, { force: true })
      const skipMarker = path.join(tmpDir, 'docker-exec-skip-rebuilt.skip')
      if (skipRebuild) fs.writeFileSync(skipMarker, '1\n')
      else fs.rmSync(skipMarker, { force: true })

      const result = spawnSync('sh', [entrypointPath], {
        cwd: appDir,
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
          ...extraEnv,
        },
        encoding: 'utf8',
        timeout: 30_000,
      })
      assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout)
      return fs.existsSync(yarnLog)
        ? fs.readFileSync(yarnLog, 'utf8').trim().split('\n').filter(Boolean)
        : []
    },
    cleanup() {
      fs.rmSync(tempDir, { recursive: true, force: true })
    },
  }
}

test('monorepo dev-entrypoint.sh authorizes bundled Compose Postgres on normal and skip-rebuild paths, and blocks external hosts', async (t) => {
  const harness = createEntrypointHarness({ entrypointRelPath: 'docker/scripts/dev-entrypoint.sh', isMonorepo: true })
  t.after(() => harness.cleanup())

  const defaultDbUrl = 'postgres://postgres:postgres@mercato-postgres-local:5432/open-mercato'
  const normalCalls = harness.run({ DATABASE_URL: defaultDbUrl })
  assert.equal(normalCalls.at(-1), 'dev --allow-remote-database=mercato-postgres-local:5432/open-mercato')

  // Verify the exact argument passed to `yarn dev` satisfies assertDatabaseWriteAllowed.
  const devArg = normalCalls.at(-1).slice('dev '.length)
  const allowed = await assertDatabaseWriteAllowed({
    projectDir: path.join(harness.appDir, 'apps', 'mercato'),
    env: { DATABASE_URL: defaultDbUrl },
    argv: [devArg],
    input: {},
    output: {},
  })
  assert.equal(allowed.target, 'mercato-postgres-local:5432/open-mercato')

  // Custom DEPLOY_ENV + custom DB name.
  const customEnvCalls = harness.run({
    DEPLOY_ENV: 'dev2',
    DATABASE_URL: 'postgres://postgres:postgres@mercato-postgres-dev2:5432/custom_db',
  })
  assert.equal(customEnvCalls.at(-1), 'dev --allow-remote-database=mercato-postgres-dev2:5432/custom_db')

  // Skip-rebuild fast path also authorizes bundled Compose Postgres.
  const skipRebuildCalls = harness.run({ DATABASE_URL: defaultDbUrl }, { skipRebuild: true })
  assert.deepEqual(skipRebuildCalls, ['dev --allow-remote-database=mercato-postgres-local:5432/open-mercato'])

  // External host must NOT be auto-authorized so dev-database-write-guard.mjs still refuses writes.
  const externalDbUrl = 'postgres://owner:secret@prod-db.example.com:5432/open-mercato'
  const externalCalls = harness.run({ DATABASE_URL: externalDbUrl })
  assert.equal(externalCalls.at(-1), 'dev')
  await assert.rejects(
    assertDatabaseWriteAllowed({
      projectDir: path.join(harness.appDir, 'apps', 'mercato'),
      env: { DATABASE_URL: externalDbUrl },
      argv: [],
      input: {},
      output: {},
    }),
    /Remote database writes are blocked for prod-db\.example\.com:5432\/open-mercato/,
  )
})

test('create-app template dev-entrypoint.sh authorizes bundled postgres service and withholds authorization for external hosts', async (t) => {
  const harness = createEntrypointHarness({
    entrypointRelPath: 'packages/create-app/template/docker/scripts/dev-entrypoint.sh',
    isMonorepo: false,
  })
  t.after(() => harness.cleanup())

  const bundledDbUrl = 'postgres://postgres:postgres@postgres:5432/open-mercato'
  const bundledCalls = harness.run({ DATABASE_URL: bundledDbUrl })
  assert.equal(bundledCalls.at(-1), 'dev --allow-remote-database=postgres:5432/open-mercato')
  const bundledArg = bundledCalls.at(-1).slice('dev '.length)
  const allowed = await assertDatabaseWriteAllowed({
    projectDir: harness.appDir,
    env: { DATABASE_URL: bundledDbUrl },
    argv: [bundledArg],
    input: {},
    output: {},
  })
  assert.equal(allowed.target, 'postgres:5432/open-mercato')

  const externalDbUrl = 'postgres://owner:secret@prod-db.example.com:5432/open-mercato'
  const externalCalls = harness.run({ DATABASE_URL: externalDbUrl })
  assert.equal(externalCalls.at(-1), 'dev')
  await assert.rejects(
    assertDatabaseWriteAllowed({
      projectDir: harness.appDir,
      env: { DATABASE_URL: externalDbUrl },
      argv: [],
      input: {},
      output: {},
    }),
    /Remote database writes are blocked for prod-db\.example\.com:5432\/open-mercato/,
  )
})
